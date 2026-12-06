/* ========================================================================
   PTQVI NODE — ENDPOINTS REST DE ENJAMBRES, UPLOAD-SEED Y REPLICACIÓN
   ubicacion: src/api/routes-torrents.js
   ======================================================================== */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { HttpError, sendJson, readJsonBody } from "./http-utils.js";
import { parseMultipartUpload } from "./multipart-parser.js";

const MAX_CONSUMED_TX_HISTORY = 5000;
const VALID_MAGNET_BTIH_REGEX = /^magnet:\?.*xt=urn:btih:([a-f0-9]{40}|[a-z2-7]{32})(?:&|$)/i;
const NANO_WALLET_REGEX = /^(?:nano|xrb)_[13][13456789abcdefghijkmnopqrstuwxyz]{59}$/i;
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

function base32ToHex40(base32Str) {
  const clean = String(base32Str || "")
    .trim()
    .toLowerCase();
  if (clean.length !== 32) return "";
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) return "";
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return bytes.length === 20 ? Buffer.from(bytes).toString("hex") : "";
}

function extractNormalizedBtih(magnetURI) {
  const match = String(magnetURI || "")
    .trim()
    .match(VALID_MAGNET_BTIH_REGEX);
  if (!match) return "";
  const raw = match[1].toLowerCase();
  return raw.length === 32 ? base32ToHex40(raw) : raw;
}

function isInsideDirectory(parentDir, targetPath) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(targetPath));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function validateOptionalWallet(rawWallet) {
  const clean = String(rawWallet || "")
    .trim()
    .toLowerCase()
    .replace(/^xrb_/, "nano_");
  if (!clean) return "";
  if (!NANO_WALLET_REGEX.test(clean)) {
    throw new HttpError(400, `Dirección creatorWallet inválida: ${rawWallet}`);
  }
  return clean;
}

export function createTorrentRoutesHandler({
  config = {},
  paths = {},
  seederEngine = null,
  paymentEngine = null,
  nanoBridge = null,
  hasValidAdminToken
}) {
  const dataDir = path.resolve(paths.absData || "./data");
  const torrentsDir = path.resolve(paths.absTorrents || path.join(dataDir, "torrents"));
  const consumedTxFile = path.join(dataDir, "consumed-replication-txs.json");
  // Map<txHashUpper, { infoHash: string, consumedAt: string }>
  const consumedTxRecords = new Map();
  const inFlightTxHashes = new Set();

  try {
    if (fs.existsSync(consumedTxFile)) {
      const parsed = JSON.parse(fs.readFileSync(consumedTxFile, "utf-8").replace(/^\uFEFF/, ""));
      if (Array.isArray(parsed)) {
        // Migración automática desde formato array legado
        parsed.slice(-MAX_CONSUMED_TX_HISTORY).forEach((h) => {
          const norm = String(h || "")
            .trim()
            .toUpperCase();
          if (/^[0-9A-F]{64}$/.test(norm)) {
            consumedTxRecords.set(norm, { infoHash: "", consumedAt: "" });
          }
        });
      } else if (parsed && typeof parsed === "object") {
        Object.entries(parsed)
          .slice(-MAX_CONSUMED_TX_HISTORY)
          .forEach(([hash, meta]) => {
            const norm = String(hash || "")
              .trim()
              .toUpperCase();
            if (/^[0-9A-F]{64}$/.test(norm)) {
              consumedTxRecords.set(norm, {
                infoHash: String(meta?.infoHash || "")
                  .trim()
                  .toLowerCase(),
                consumedAt: String(meta?.consumedAt || "")
              });
            }
          });
      }
    }
  } catch (err) {
    console.warn(`[PTQVI ROUTES] No se pudo cargar historial de TX consumidas: ${err.message}`);
  }

  function markTxHashConsumed(txHash, infoHash = "") {
    if (!txHash) return;
    if (consumedTxRecords.size >= MAX_CONSUMED_TX_HISTORY) {
      const oldest = consumedTxRecords.keys().next().value;
      if (oldest) consumedTxRecords.delete(oldest);
    }
    consumedTxRecords.set(txHash, {
      infoHash: String(infoHash || "")
        .trim()
        .toLowerCase(),
      consumedAt: new Date().toISOString()
    });

    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const tmpPath = `${consumedTxFile}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      const serialized = Object.fromEntries(consumedTxRecords.entries());
      fs.writeFileSync(tmpPath, JSON.stringify(serialized, null, 2), "utf-8");
      fs.renameSync(tmpPath, consumedTxFile);
    } catch (err) {
      console.warn(`[PTQVI ROUTES] Error persistiendo TX consumida: ${err.message}`);
    }
  }

  async function verifyPaymentWithRetry(
    txHash,
    nodeWallet,
    { maxAttempts = 5, delayMs = 1200, minAmountXno = 0 } = {}
  ) {
    let lastResult = { verified: false, reason: "Sin respuesta del nodo RPC." };
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        lastResult = await nanoBridge.verifyOnChainReceipt(txHash, nodeWallet, { minAmountXno });
        if (lastResult?.verified) {
          return lastResult;
        }
      } catch (err) {
        lastResult = { verified: false, reason: err.message };
      }
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
    return lastResult;
  }

  async function resolveTorrentFromRequest(req) {
    const body = await readJsonBody(req);
    const targetId = String(body.infoHash || body.magnetURI || body.magnetUri || "").trim();
    if (!targetId) return { body, torrent: null, targetId: "" };

    const torrent = seederEngine.findActiveTorrent
      ? seederEngine.findActiveTorrent(targetId)
      : await Promise.resolve(seederEngine.client?.get?.(targetId));

    return { body, torrent, targetId };
  }

  /**
   * Maneja rutas públicas de lectura y replicación pagada on-chain (antes del filtro admin).
   * Retorna `true` si la ruta fue atendida.
   */
  async function handlePublicTorrentRoutes(req, res, pathname) {
    if (req.method === "GET" && pathname === "/api/torrents") {
      const telemetry = seederEngine?.getSwarmTelemetry ? seederEngine.getSwarmTelemetry() : { torrents: [] };
      sendJson(res, 200, { ok: true, ...telemetry });
      return true;
    }

    if (req.method === "GET" && pathname === "/api/peers") {
      const telemetry = seederEngine?.getSwarmTelemetry ? seederEngine.getSwarmTelemetry() : { torrents: [] };
      const peers = [];
      for (const t of telemetry.torrents || []) {
        for (const p of t.peers || []) {
          peers.push({ infoHash: t.infoHash, torrentName: t.name, ...p });
        }
      }
      sendJson(res, 200, { ok: true, count: peers.length, peers });
      return true;
    }

    if (req.method === "POST" && pathname === "/api/torrents/replicate") {
      if (!seederEngine) {
        throw new HttpError(503, "Motor Seeder no inicializado.");
      }

      const body = await readJsonBody(req);
      const magnet = String(body.magnetURI || body.magnetUri || body.magnet || "").trim();
      const requestedBtih = extractNormalizedBtih(magnet);
      if (!magnet || !requestedBtih) {
        throw new HttpError(400, "magnetURI inválido o ausente: se requiere hash BTIH válido (40 hex).");
      }

      const cleanCreator = validateOptionalWallet(body.creatorWallet);
      const cleanTitle = String(body.title || body.name || "").trim();
      const role = String(body.role || "REEL").trim() || "REEL";

      const nodeWallet = nanoBridge?.getActiveWalletAddress ? nanoBridge.getActiveWalletAddress() : "";
      const txHash = String(body.payment?.txHash || "")
        .trim()
        .toUpperCase();
      const isAdminBypass = hasValidAdminToken(req);

      if (nodeWallet && !isAdminBypass) {
        if (!/^[0-9A-F]{64}$/.test(txHash)) {
          sendJson(res, 402, {
            ok: false,
            error: `Pago requerido: envía XNO a ${nodeWallet} y adjunta payment.txHash válido (64 hex).`
          });
          return true;
        }

        const existingRecord = consumedTxRecords.get(txHash);
        if (existingRecord) {
          // Idempotencia: si es un reintento para el MISMO infoHash, asegurar descarga y responder 200 OK
          if (existingRecord.infoHash && existingRecord.infoHash === requestedBtih) {
            const added = await seederEngine.addMagnetToNode(magnet, {
              role,
              creatorWallet: cleanCreator,
              name: cleanTitle
            });
            sendJson(res, 200, {
              ok: true,
              status: "ALREADY_REPLICATING",
              infoHash: added.infoHash,
              name: added.name,
              magnetURI: added.magnetURI,
              verifiedTxHash: txHash
            });
            return true;
          }

          sendJson(res, 402, {
            ok: false,
            error: `El txHash ${txHash} ya fue utilizado previamente en otra orden de replicación.`
          });
          return true;
        }

        if (inFlightTxHashes.has(txHash)) {
          sendJson(res, 409, {
            ok: false,
            error: `El txHash ${txHash} ya se encuentra en proceso de verificación.`
          });
          return true;
        }

        if (typeof nanoBridge?.verifyOnChainReceipt !== "function") {
          throw new HttpError(503, "Puente RPC de verificación Nano no disponible.");
        }

        inFlightTxHashes.add(txHash);
        try {
          const minPaymentXno = Number(config?.replication?.minPaymentXno ?? 0.0001);
          const verification = await verifyPaymentWithRetry(txHash, nodeWallet, {
            maxAttempts: 6,
            delayMs: 1500,
            minAmountXno: minPaymentXno
          });

          if (!verification?.verified) {
            sendJson(res, 402, {
              ok: false,
              error: `El txHash ${txHash} no pudo verificarse hacia ${nodeWallet} (${verification?.reason || "bloque no encontrado o no confirmado en RPC"}).`
            });
            return true;
          }

          markTxHashConsumed(txHash, requestedBtih);
        } finally {
          inFlightTxHashes.delete(txHash);
        }

        if (typeof nanoBridge?.sweepReceivableBlocks === "function") {
          nanoBridge.sweepReceivableBlocks().catch(() => {});
          setTimeout(() => {
            nanoBridge.sweepReceivableBlocks().catch(() => {});
          }, 3500);
        }
      }

      const added = await seederEngine.addMagnetToNode(magnet, {
        role,
        creatorWallet: cleanCreator,
        name: cleanTitle
      });

      if (paymentEngine?.setTorrentEconomicPolicy && added?.infoHash && Number(body.pricePerChunkXno) > 0) {
        paymentEngine.setTorrentEconomicPolicy(added.infoHash, {
          creatorWallet: cleanCreator,
          pricePerChunkXno: Number(body.pricePerChunkXno),
          isCommunityFree: !cleanCreator
        });
      }

      console.log(
        `[PTQVI REPLICATE] Descarga directa iniciada: "${cleanTitle || added.name}" (${added.infoHash.slice(0, 12)}...) | TX: ${txHash || "ADMIN_TOKEN"}`
      );

      sendJson(res, 200, {
        ok: true,
        status: "DOWNLOADING",
        infoHash: added.infoHash,
        name: added.name,
        magnetURI: added.magnetURI,
        verifiedTxHash: txHash || null
      });
      return true;
    }

    return false;
  }

  /**
   * Maneja mutaciones administrativas sobre bobinas y archivos locales.
   * Retorna `true` si la ruta fue atendida.
   */
  async function handleAdminTorrentRoutes(req, res, pathname) {
    if (req.method === "POST" && pathname === "/api/upload-seed") {
      if (!seederEngine) throw new HttpError(503, "Motor Seeder no inicializado.");

      const { fields, file } = await parseMultipartUpload(req, torrentsDir);
      if (!file) throw new HttpError(400, "No se adjuntó ningún archivo para sembrar.");

      try {
        const cleanCreator = validateOptionalWallet(fields.creatorWallet);
        const seeded = await seederEngine.seedLocalFile(file.savedPath, {
          name: String(fields.title || fields.name || file.originalName || "").trim(),
          creatorWallet: cleanCreator,
          role: String(fields.role || "REEL").trim() || "REEL",
          copyToStore: false
        });

        sendJson(res, 200, {
          ok: true,
          infoHash: seeded.infoHash,
          magnetUri: seeded.magnetURI,
          magnetURI: seeded.magnetURI,
          name: seeded.name,
          sizeBytes: seeded.sizeBytes,
          pieceLength: seeded.torrent?.pieceLength || 16384
        });
      } catch (seedErr) {
        if (file.savedPath) {
          await fsp.unlink(file.savedPath).catch(() => {});
        }
        throw seedErr;
      }
      return true;
    }

    if (req.method === "POST" && (pathname === "/api/torrents/seed" || pathname === "/api/torrents/start_seed")) {
      if (!seederEngine) throw new HttpError(503, "Motor Seeder no inicializado.");

      const body = await readJsonBody(req);
      const rawFilePath = String(body.filePath || "").trim();
      if (!rawFilePath) throw new HttpError(400, "El campo 'filePath' es obligatorio.");

      const resolvedSrc = path.resolve(rawFilePath);
      if (isInsideDirectory(dataDir, resolvedSrc) && !isInsideDirectory(torrentsDir, resolvedSrc)) {
        throw new HttpError(
          403,
          "Acceso denegado: no se permite sembrar archivos internos de configuración o billetera en ./data/."
        );
      }

      const cleanCreator = validateOptionalWallet(body.creatorWallet);
      const seeded = await seederEngine.seedLocalFile(resolvedSrc, {
        name: String(body.name || "").trim(),
        creatorWallet: cleanCreator,
        role: String(body.role || "REEL").trim() || "REEL",
        copyToStore: body.copyToStore !== false
      });

      sendJson(res, 200, {
        ok: true,
        infoHash: seeded.infoHash,
        magnetURI: seeded.magnetURI,
        name: seeded.name
      });
      return true;
    }

    if (req.method === "POST" && (pathname === "/api/torrents/add" || pathname === "/api/torrents/add_magnet_leech")) {
      if (!seederEngine) throw new HttpError(503, "Motor Seeder no inicializado.");

      const body = await readJsonBody(req);
      const magnet = String(body.magnetURI || body.magnetUri || body.magnet || "").trim();
      if (!magnet || !VALID_MAGNET_BTIH_REGEX.test(magnet)) {
        throw new HttpError(400, "El campo 'magnetURI' es obligatorio y debe contener un BTIH válido.");
      }

      const cleanCreator = validateOptionalWallet(body.creatorWallet);
      const added = await seederEngine.addMagnetToNode(magnet, {
        role: String(body.role || "REEL").trim() || "REEL",
        creatorWallet: cleanCreator,
        name: String(body.name || body.title || "").trim()
      });

      sendJson(res, 200, {
        ok: true,
        infoHash: added.infoHash,
        name: added.name,
        magnetURI: added.magnetURI
      });
      return true;
    }

    if (req.method === "POST" && (pathname === "/api/torrents/pause" || pathname === "/api/torrents/pause_torrent")) {
      if (!seederEngine) throw new HttpError(503, "Motor Seeder no inicializado.");
      const { torrent } = await resolveTorrentFromRequest(req);
      if (!torrent) throw new HttpError(404, "Torrent no encontrado.");

      torrent.pause();
      sendJson(res, 200, {
        ok: true,
        infoHash: String(torrent.infoHash || "").toLowerCase(),
        paused: true
      });
      return true;
    }

    if (req.method === "POST" && (pathname === "/api/torrents/resume" || pathname === "/api/torrents/resume_torrent")) {
      if (!seederEngine) throw new HttpError(503, "Motor Seeder no inicializado.");
      const { torrent } = await resolveTorrentFromRequest(req);
      if (!torrent) throw new HttpError(404, "Torrent no encontrado.");

      torrent.resume();
      sendJson(res, 200, {
        ok: true,
        infoHash: String(torrent.infoHash || "").toLowerCase(),
        paused: false
      });
      return true;
    }

    if (
      (req.method === "POST" && (pathname === "/api/torrents/remove" || pathname === "/api/torrents/remove_torrent")) ||
      (req.method === "DELETE" && pathname.startsWith("/api/torrents/"))
    ) {
      if (!seederEngine) throw new HttpError(503, "Motor Seeder no inicializado.");

      const body = req.method === "POST" ? await readJsonBody(req) : {};
      let pathHash = "";
      if (req.method === "DELETE") {
        try {
          pathHash = decodeURIComponent(pathname.slice("/api/torrents/".length)).trim();
        } catch {
          throw new HttpError(400, "Identificador infoHash malformado en la URL.");
        }
      }

      const targetId = String(body.infoHash || body.magnetURI || pathHash || "").trim();
      if (!targetId) {
        throw new HttpError(400, "Se requiere 'infoHash' para eliminar la bobina.");
      }

      const removed = await seederEngine.removeTorrent(targetId, {
        deleteFiles: Boolean(body.deleteFiles)
      });
      sendJson(res, 200, { ok: true, removed });
      return true;
    }

    return false;
  }

  return {
    handlePublicTorrentRoutes,
    handleAdminTorrentRoutes
  };
}

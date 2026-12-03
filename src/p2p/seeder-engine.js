/* ========================================================================
   PTQVI NODE — MOTOR WEBTORRENT PERSISTENTE EN DISCO + BEP-10 + MONITORÍA
   ubicacion: src/p2p/seeder-engine.js
   ======================================================================== */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import WebTorrent from "webtorrent";
import { WIRE_CHUNK_BYTES } from "./wire-handshake.js";
import { buildNanflixMagnetURI, isStrictNanoAddress } from "../nano/wallet.js";
import { buildTorrentBufferFromFile } from "./torrent-builder.js";
import { createSeederRegistry, normalizeInfoHash } from "./seeder-registry.js";

const VALID_MAGNET_BTIH_REGEX = /^magnet:\?.*xt=urn:btih:([a-f0-9]{40}|[a-z2-7]{32})(?:&|$)/i;
const VIDEO_EXT_REGEX = /\.(mp4|webm|mkv|m4v|ogg|mov)$/i;
const MAX_BROWSER_MONITOR_LOGS = 120;
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

// Políticas de control BEP-10 (DHT habilitado para descubrimiento, descarga condicionada a PGP + XNO)
const BEP10_HANDSHAKE_TIMEOUT_MS = 8000;
const BEP10_RECHECK_INTERVAL_MS = 500;
const WIRE_LOG_COOLDOWN_MS = 15000;

function base32ToHex40(base32Str) {
  const clean = String(base32Str || "").trim().toLowerCase();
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

function extractBtihFromMagnet(magnetURI) {
  const match = String(magnetURI || "")
    .trim()
    .match(VALID_MAGNET_BTIH_REGEX);
  if (!match) return "";

  const rawBtih = match[1].toLowerCase();
  return rawBtih.length === 32 ? base32ToHex40(rawBtih) : rawBtih;
}

function extractCreatorWalletFromMagnet(magnetURI) {
  const match = String(magnetURI || "").match(
    /(?:[?&])(?:creator_wallet|creator)=((?:nano|xrb)_[13][13456789abcdefghijkmnopqrstuwxyz]{59})(?:&|$)/i
  );
  if (!match) return "";
  const normalized = match[1].toLowerCase().replace(/^xrb_/, "nano_");
  return isStrictNanoAddress(normalized) ? normalized : "";
}

function buildCanonicalMagnet(btih, { name = "", creatorWallet = "", trackers = [] } = {}) {
  if (creatorWallet) {
    return buildNanflixMagnetURI({
      infoHash: btih,
      name,
      creatorWallet,
      trackers
    });
  }

  const params = [`xt=urn:btih:${btih}`];
  if (name) {
    params.push(`dn=${encodeURIComponent(name)}`);
  }
  for (const tr of trackers) {
    const cleanTr = String(tr || "").trim();
    if (cleanTr) {
      params.push(`tr=${encodeURIComponent(cleanTr)}`);
    }
  }
  return `magnet:?${params.join("&")}`;
}

function sanitizeFilename(rawName, fallback = "rollo.bin") {
  const base = path.basename(String(rawName || "").trim());
  const cleaned = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim();
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : fallback;
}

function normalizeCreatorWallet(rawWallet) {
  const clean = String(rawWallet || "")
    .trim()
    .toLowerCase()
    .replace(/^xrb_/, "nano_");
  if (!clean) return "";
  if (!isStrictNanoAddress(clean)) {
    throw new Error(`creatorWallet inválida: ${rawWallet}`);
  }
  return clean;
}

function isSubPath(parentDir, candidatePath) {
  const resolvedParent = path.resolve(parentDir);
  const resolvedCandidate = path.resolve(candidatePath);
  return (
    resolvedCandidate !== resolvedParent &&
    resolvedCandidate.startsWith(resolvedParent + path.sep)
  );
}

function resolveUniqueTargetPath(targetDir, safeBaseName, sourcePath) {
  const candidate = path.join(targetDir, safeBaseName);
  if (!fs.existsSync(candidate) || path.resolve(sourcePath) === candidate) {
    return candidate;
  }

  const ext = path.extname(safeBaseName);
  const stem = path.basename(safeBaseName, ext);
  const suffix = crypto.randomBytes(2).toString("hex");
  return path.join(targetDir, `${stem}_${suffix}${ext}`);
}

/**
 * Crea el motor P2P persistente en disco para el nodo dedicado PTQVI.
 */
export function createPtqviSeederEngine({
  torrentsDir,
  dataDir,
  wireManager,
  paymentEngine = null,
  trustVerifier = null,
  config = {}
} = {}) {
  const events = new EventEmitter();
  const absTorrentsDir = path.resolve(torrentsDir);
  const registry = createSeederRegistry(dataDir);

  const localTrackerUrl = `ws://127.0.0.1:${config?.network?.trackerWsPort || 8000}`;
  const bootstrapTrackers = Array.isArray(config?.p2p?.bootstrapTrackers)
    ? config.p2p.bootstrapTrackers.filter((u) => !/tracker\.btorrent\.xyz/i.test(String(u)))
    : [
        "wss://tracker.openwebtorrent.com",
        "wss://tracker.webtorrent.dev"
      ];

  const announceTrackers = Array.from(new Set([localTrackerUrl, ...bootstrapTrackers]));

  // DHT permanece habilitado para descubrimiento descentralizado si caen los trackers
  const client = new WebTorrent({ dht: true });

  const inFlightSeeds = new Map();
  const inFlightMagnets = new Map();
  const peerLogCooldowns = new Map();

  // Buffer circular de logs estructurados para monitoría desde el navegador (/api/torrents)
  const monitorLogs = [];
  let logSeq = 0;

  function pushMonitorLog(level, stage, message, meta = {}) {
    const entry = {
      id: ++logSeq,
      ts: new Date().toISOString(),
      level,
      stage,
      message,
      ...meta
    };
    monitorLogs.push(entry);
    if (monitorLogs.length > MAX_BROWSER_MONITOR_LOGS) {
      monitorLogs.shift();
    }
    events.emit("log", entry);

    const prefix = `[PTQVI SEEDER // ${stage}]`;
    if (level === "error") {
      console.error(prefix, message);
    } else if (level === "warn") {
      console.warn(prefix, message);
    } else {
      console.log(prefix, message);
    }
    return entry;
  }

  function shouldLogPeerEvent(infoHash, peerId) {
    const key = `${infoHash}:${peerId}`;
    const now = Date.now();
    const lastTs = peerLogCooldowns.get(key) || 0;
    if (now - lastTs < WIRE_LOG_COOLDOWN_MS) {
      return false;
    }
    peerLogCooldowns.set(key, now);

    if (peerLogCooldowns.size > 500) {
      for (const [k, ts] of peerLogCooldowns.entries()) {
        if (now - ts >= WIRE_LOG_COOLDOWN_MS) peerLogCooldowns.delete(k);
      }
    }
    return true;
  }

  /**
   * Evalúa si el peer presentó billetera Nano (XNO) + huella PGP válida vía BEP-10.
   */
  function isPeerAuthorizedForTransfer(infoHash, peerId) {
    if (!wireManager?.getSwarmSnapshot) return false;
    const cleanPeerId = String(peerId || "").trim().toLowerCase();
    if (!cleanPeerId) return false;

    const snapshot = wireManager.getSwarmSnapshot(infoHash);
    if (!Array.isArray(snapshot)) return false;

    const peerRecord = snapshot.find(
      (p) => String(p?.peerId || "").trim().toLowerCase() === cleanPeerId
    );
    if (!peerRecord) return false;

    const wallet = String(peerRecord.wallet || "").trim().toLowerCase().replace(/^xrb_/, "nano_");
    const hasValidWallet = isStrictNanoAddress(wallet);

    const fingerprint = String(peerRecord.pgpFingerprint || "")
      .replace(/\s+/g, "")
      .toUpperCase();
    const hasValidFingerprint = /^[A-F0-9]{40}$/.test(fingerprint);

    if (!hasValidWallet || !hasValidFingerprint) {
      return false;
    }

    // Si existe trustVerifier con lista de revocación/sanciones, verificar que no esté bloqueado
    if (trustVerifier?.isFingerprintBanned && trustVerifier.isFingerprintBanned(fingerprint)) {
      return false;
    }

    return true;
  }

  client.on("error", (err) => {
    pushMonitorLog("error", "CLIENT", err?.message || String(err));
    events.emit("error", err);
  });

  function findActiveTorrent(infoHashOrMagnet) {
    const raw = String(infoHashOrMagnet || "").trim();
    if (!raw || !Array.isArray(client.torrents)) return null;

    const targetHash = extractBtihFromMagnet(raw) || normalizeInfoHash(raw);
    if (!targetHash) return null;

    return client.torrents.find((t) => normalizeInfoHash(t?.infoHash) === targetHash) || null;
  }

  /**
   * Vincula extensión BEP-10 (nanflix_xno_wire), gate PGP+XNO y contabilidad de 16 KB.
   */
  function attachWireTracking(torrent) {
    if (!torrent || typeof torrent.on !== "function" || torrent._ptqviTracked) return;
    torrent._ptqviTracked = true;

    const getHash = () => normalizeInfoHash(torrent.infoHash);
    let lastProgressMilestone = -1;

    torrent.on("error", (err) => {
      const h = getHash();
      pushMonitorLog("error", "SWARM-ERR", err?.message || String(err), { infoHash: h });
    });

    torrent.on("metadata", () => {
      const h = getHash();
      pushMonitorLog(
        "info",
        "METADATA",
        `Metadatos BEP-9 recibidos para "${torrent.name}" (${((torrent.length || 0) / (1024 * 1024)).toFixed(2)} MB).`,
        {
          infoHash: h,
          name: torrent.name,
          sizeBytes: torrent.length || 0
        }
      );
    });

    torrent.on("warning", (warn) => {
      const h = getHash();
      const msg = warn?.message || String(warn);
      if (!/tracker\.btorrent\.xyz/i.test(msg)) {
        pushMonitorLog("warn", "SWARM-WARN", msg, { infoHash: h });
      }
    });

    torrent.on("download", () => {
      const h = getHash();
      const pct = Math.floor((torrent.progress || 0) * 100);
      const milestone = Math.floor(pct / 20) * 20;
      if (milestone > lastProgressMilestone && milestone > 0 && milestone < 100) {
        lastProgressMilestone = milestone;
        pushMonitorLog(
          "info",
          "DOWNLOAD",
          `Descarga "${torrent.name || h.slice(0, 12)}": ${pct}% (${(torrent.downloadSpeed / 1024).toFixed(1)} KB/s | Peers: ${torrent.numPeers}).`,
          { infoHash: h, progress: pct, numPeers: torrent.numPeers }
        );
      }
    });

    torrent.on("done", () => {
      const h = getHash();
      pushMonitorLog(
        "info",
        "SEEDING",
        `✔ Descarga completada al 100%. Sembrando "${torrent.name || h.slice(0, 12)}" en disco.`,
        { infoHash: h, sizeBytes: torrent.length || 0 }
      );
    });

    const bindSingleWire = (wire) => {
      if (!wire || wire._ptqviWireBound) return;
      wire._ptqviWireBound = true;

      const h = getHash();
      const resolvePeerId = () => wire.peerId || wire.remoteAddress || "unknown-peer";
      const peerLabel = String(resolvePeerId()).slice(0, 16);
      const connectedAt = Date.now();
      let authorized = false;

      // 1. Estrangular (choke) por defecto: sin handshake BEP-10 (PGP + XNO) no se transfieren piezas
      if (typeof wire.choke === "function") {
        wire.choke();
      }

      // Interceptar peticiones entrantes de bloques mientras el peer no esté verificado
      const originalOnRequest = typeof wire._onRequest === "function" ? wire._onRequest.bind(wire) : null;
      if (originalOnRequest) {
        wire._onRequest = (index, offset, length) => {
          if (!authorized) {
            if (typeof wire.choke === "function") wire.choke();
            return;
          }
          return originalOnRequest(index, offset, length);
        };
      }

      if (wireManager?.Extension) {
        try {
          wire.use(wireManager.Extension);
        } catch (err) {
          pushMonitorLog("warn", "BEP10", `No se pudo inyectar extensión BEP-10: ${err.message}`, {
            infoHash: h
          });
        }
      }

      // 2. Bucle de verificación BEP-10 (PGP + Nano XNO) con ventana de gracia de 8s
      const authTimer = setInterval(() => {
        if (wire.destroyed) {
          clearInterval(authTimer);
          return;
        }

        const currentPeerId = resolvePeerId();
        if (isPeerAuthorizedForTransfer(h, currentPeerId)) {
          authorized = true;
          clearInterval(authTimer);
          if (typeof wire.unchoke === "function") {
            wire.unchoke();
          }
          pushMonitorLog(
            "info",
            "WIRE-CONNECT",
            `✔ Peer verificado (PGP + XNO) ${String(currentPeerId).slice(0, 16)}... habilitado en ${h.slice(0, 12)}...`,
            { infoHash: h, peerId: currentPeerId, type: wire.type || "webrtc" }
          );
          return;
        }

        // Mantener choked mientras espera credenciales
        if (typeof wire.choke === "function" && !wire.amChoking) {
          wire.choke();
        }

        // Si agota el tiempo de gracia sin PGP + Nano XNO, cerrar túnel (ej. crawlers DHT -BM0001-)
        if (Date.now() - connectedAt >= BEP10_HANDSHAKE_TIMEOUT_MS) {
          clearInterval(authTimer);
          if (shouldLogPeerEvent(h, currentPeerId)) {
            console.debug(
              `[PTQVI BEP10-GATE] Túnel cerrado para peer ${peerLabel}... (sin credenciales PGP/XNO en ${BEP10_HANDSHAKE_TIMEOUT_MS}ms).`
            );
          }
          if (typeof wire.destroy === "function") {
            wire.destroy();
          }
        }
      }, BEP10_RECHECK_INTERVAL_MS);
      authTimer.unref?.();

      wire.on("upload", (bytes) => {
        if (!authorized) return;
        const currentHash = getHash();
        if (currentHash && bytes > 0 && wireManager?.recordChunkTransfer) {
          wireManager.recordChunkTransfer(currentHash, resolvePeerId(), "upload", bytes);
        }
      });

      wire.on("download", (bytes) => {
        if (!authorized) return;
        const currentHash = getHash();
        if (currentHash && bytes > 0 && wireManager?.recordChunkTransfer) {
          wireManager.recordChunkTransfer(currentHash, resolvePeerId(), "download", bytes);
        }
      });

      wire.once("close", () => {
        clearInterval(authTimer);
        wire._ptqviWireBound = false;
        const currentPeerId = resolvePeerId();
        // Solo registrar desconexión en la UI si el peer estaba verificado o cumple cooldown
        if (authorized) {
          pushMonitorLog(
            "debug",
            "WIRE-CLOSE",
            `Peer verificado ${peerLabel}... desconectado de ${getHash().slice(0, 12)}...`,
            { infoHash: getHash(), peerId: currentPeerId }
          );
        }
      });
    };

    if (Array.isArray(torrent.wires)) {
      torrent.wires.forEach(bindSingleWire);
    }
    torrent.on("wire", bindSingleWire);
  }

  /**
   * Registra políticas económicas, persiste en seeding-registry.json y vincula BEP-10.
   */
  function finalizeAndPersist(torrent, metadata) {
    attachWireTracking(torrent);

    if (paymentEngine?.setTorrentEconomicPolicy) {
      paymentEngine.setTorrentEconomicPolicy(metadata.infoHash, {
        creatorWallet: metadata.creatorWallet,
        isCommunityFree: !metadata.creatorWallet
      });
    }

    return registry.upsert(metadata);
  }

  /**
   * Siembra un archivo local en disco generando un .torrent BEP-3 en Buffer.
   */
  function seedLocalFile(
    filePath,
    { name = "", creatorWallet = "", role = "REEL", copyToStore = true } = {}
  ) {
    const rawPath = String(filePath || "").trim();
    if (!rawPath) {
      return Promise.reject(new Error("Ruta de archivo vacía al intentar sembrar."));
    }

    const resolvedSrc = path.resolve(rawPath);
    if (!fs.existsSync(resolvedSrc) || !fs.statSync(resolvedSrc).isFile()) {
      return Promise.reject(
        new Error(`El archivo a sembrar no existe o no es válido: ${resolvedSrc}`)
      );
    }

    const existingEntry = registry.findByFilePath(resolvedSrc);
    if (existingEntry) {
      const activeTorrent = findActiveTorrent(existingEntry.infoHash);
      if (activeTorrent) {
        attachWireTracking(activeTorrent);
        return Promise.resolve({ ...existingEntry, torrent: activeTorrent });
      }
    }

    const safeBaseName = sanitizeFilename(path.basename(resolvedSrc));
    const targetPath = copyToStore
      ? resolveUniqueTargetPath(absTorrentsDir, safeBaseName, resolvedSrc)
      : resolvedSrc;

    if (inFlightSeeds.has(targetPath)) {
      return inFlightSeeds.get(targetPath);
    }

    const task = (async () => {
      const cleanCreator = normalizeCreatorWallet(creatorWallet);
      let copiedFileCreated = false;

      if (copyToStore) {
        await fs.promises.mkdir(absTorrentsDir, { recursive: true });
        if (resolvedSrc !== targetPath) {
          await fs.promises.copyFile(resolvedSrc, targetPath);
          copiedFileCreated = true;
        }
      }

      const displayName = String(name || safeBaseName).trim() || safeBaseName;

      try {
        const built = await buildTorrentBufferFromFile(targetPath, announceTrackers);
        if (!built?.torrentBuffer || !(built.torrentBuffer instanceof Uint8Array)) {
          throw new Error("El generador BEP-3 no devolvió un Buffer .torrent válido.");
        }

        pushMonitorLog(
          "info",
          "BEP3-BUILD",
          `Descriptor BEP-3 generado para "${displayName}" (${(built.fileSize / (1024 * 1024)).toFixed(1)} MB)`,
          { infoHash: built.infoHash, sizeBytes: built.fileSize }
        );

        const alreadyActive = findActiveTorrent(built.infoHash);
        if (alreadyActive) {
          const magnetURI = buildNanflixMagnetURI({
            infoHash: built.infoHash,
            name: displayName,
            creatorWallet: cleanCreator,
            trackers: announceTrackers
          });
          const saved = finalizeAndPersist(alreadyActive, {
            infoHash: built.infoHash,
            name: displayName,
            filePath: targetPath,
            magnetURI,
            creatorWallet: cleanCreator,
            role,
            sizeBytes: built.fileSize
          });
          return { ...saved, torrent: alreadyActive };
        }

        return await new Promise((resolve, reject) => {
          let settled = false;

          const fail = (err) => {
            if (settled) return;
            settled = true;
            reject(err instanceof Error ? err : new Error(String(err)));
          };

          let torrent;
          try {
            torrent = client.add(built.torrentBuffer, {
              path: path.dirname(targetPath),
              announce: announceTrackers
            });
          } catch (addErr) {
            return fail(addErr);
          }

          if (!torrent || typeof torrent.once !== "function") {
            return fail("WebTorrent no devolvió una instancia válida al añadir el .torrent.");
          }

          attachWireTracking(torrent);
          torrent.once("error", fail);

          const onReady = () => {
            if (settled) return;
            settled = true;

            const infoHash = normalizeInfoHash(torrent.infoHash) || built.infoHash;
            const magnetURI = buildNanflixMagnetURI({
              infoHash,
              name: displayName,
              creatorWallet: cleanCreator,
              trackers: announceTrackers
            });

            const saved = finalizeAndPersist(torrent, {
              infoHash,
              name: displayName,
              filePath: targetPath,
              magnetURI,
              creatorWallet: cleanCreator,
              role,
              sizeBytes: torrent.length || built.fileSize
            });

            pushMonitorLog(
              "info",
              "SEEDING",
              `Sembrando "${displayName}" (${infoHash.slice(0, 12)}...) | Peers: ${torrent.numPeers}`,
              { infoHash, numPeers: torrent.numPeers }
            );
            events.emit("torrent:seeding", saved);

            resolve({ ...saved, torrent });
          };

          if (torrent.ready) {
            onReady();
          } else {
            torrent.once("ready", onReady);
          }
        });
      } catch (seedErr) {
        if (copiedFileCreated && fs.existsSync(targetPath)) {
          try {
            await fs.promises.unlink(targetPath);
          } catch {}
        }
        throw seedErr;
      }
    })().finally(() => {
      inFlightSeeds.delete(targetPath);
    });

    inFlightSeeds.set(targetPath, task);
    return task;
  }

  /**
   * Descarga y re-siembra un magnetURI remoto en el almacenamiento persistente del nodo.
   */
  function addMagnetToNode(magnetURI, { role = "REEL", creatorWallet = "", name = "" } = {}) {
    const cleanMagnet = String(magnetURI || "").trim();
    const btih = extractBtihFromMagnet(cleanMagnet);

    if (!btih) {
      return Promise.reject(
        new Error("Enlace magnético inválido: se requiere 'magnet:?xt=urn:btih:<hash_40_hex>'.")
      );
    }

    let cleanCreator = "";
    try {
      cleanCreator = normalizeCreatorWallet(
        creatorWallet || extractCreatorWalletFromMagnet(cleanMagnet)
      );
    } catch (walletErr) {
      return Promise.reject(walletErr);
    }

    if (inFlightMagnets.has(btih)) {
      return inFlightMagnets.get(btih);
    }

    const existing = findActiveTorrent(btih);
    if (existing) {
      const existingHash = normalizeInfoHash(existing.infoHash) || btih;
      const stored = registry.get(existingHash);
      attachWireTracking(existing);
      return Promise.resolve({
        infoHash: existingHash,
        name: existing.name || stored?.name || name || "Rollo Activo",
        magnetURI: stored?.magnetURI || existing.magnetURI || cleanMagnet,
        torrent: existing
      });
    }

    const canonicalMagnet = buildCanonicalMagnet(btih, {
      name: String(name || "").trim(),
      creatorWallet: cleanCreator,
      trackers: announceTrackers
    });

    const task = new Promise((resolve, reject) => {
      fs.mkdirSync(absTorrentsDir, { recursive: true });

      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        pushMonitorLog(
          "error",
          "MAGNET-ERR",
          `Fallo en enjambre ${btih.slice(0, 12)}: ${err?.message || err}`,
          { infoHash: btih }
        );
        reject(err instanceof Error ? err : new Error(String(err)));
      };

      pushMonitorLog(
        "info",
        "MAGNET-ADD",
        `Buscando peers vía Trackers + DHT para ${btih.slice(0, 12)}...`,
        { infoHash: btih, trackers: announceTrackers }
      );

      let torrent;
      try {
        torrent = client.add(canonicalMagnet, {
          path: absTorrentsDir,
          announce: announceTrackers
        });
      } catch (addErr) {
        return fail(addErr);
      }

      if (!torrent || typeof torrent.once !== "function") {
        return fail("WebTorrent no pudo inicializar el torrent desde el enlace magnético.");
      }

      attachWireTracking(torrent);
      torrent.once("error", fail);

      const onReady = () => {
        if (settled) return;
        settled = true;

        const infoHash = normalizeInfoHash(torrent.infoHash) || btih;
        const safeFileName = sanitizeFilename(torrent.name || name, `Rollo_${infoHash.slice(0, 8)}`);
        const files = Array.isArray(torrent.files) ? torrent.files : [];
        const primaryFile =
          files.find((f) => VIDEO_EXT_REGEX.test(f.name)) ||
          (files.length === 1 ? files[0] : null);

        const resolvedFilePath = primaryFile?.path
          ? path.join(absTorrentsDir, primaryFile.path)
          : path.join(absTorrentsDir, safeFileName);

        const persistedMagnet = buildCanonicalMagnet(infoHash, {
          name: torrent.name || name || safeFileName,
          creatorWallet: cleanCreator,
          trackers: announceTrackers
        });

        const saved = finalizeAndPersist(torrent, {
          infoHash,
          name: torrent.name || name || safeFileName,
          filePath: resolvedFilePath,
          magnetURI: persistedMagnet,
          creatorWallet: cleanCreator,
          role,
          sizeBytes: torrent.length || 0
        });

        pushMonitorLog(
          "info",
          "REPLICATING",
          `Descargando/Replicando "${saved.name}" (${infoHash.slice(0, 12)}...) | Peers: ${torrent.numPeers}`,
          { infoHash, numPeers: torrent.numPeers, sizeBytes: saved.sizeBytes }
        );
        events.emit("torrent:added", saved);

        resolve({ ...saved, torrent });
      };

      if (torrent.ready) {
        onReady();
      } else {
        torrent.once("ready", onReady);
      }
    }).finally(() => {
      inFlightMagnets.delete(btih);
    });

    inFlightMagnets.set(btih, task);
    return task;
  }

  /**
   * Retira un torrent del cliente y opcionalmente elimina sus archivos del disco.
   */
  function removeTorrent(infoHashOrMagnet, { deleteFiles = false } = {}) {
    return new Promise((resolve) => {
      const raw = String(infoHashOrMagnet || "").trim();
      const target = findActiveTorrent(raw);
      const normalizedHash =
        normalizeInfoHash(target?.infoHash) || extractBtihFromMagnet(raw) || normalizeInfoHash(raw);

      const storedEntry = normalizedHash ? registry.remove(normalizedHash) : null;

      if (normalizedHash && paymentEngine?.clearTorrentEconomicPolicy) {
        paymentEngine.clearTorrentEconomicPolicy(normalizedHash);
      }

      const cleanupStoredPath = () => {
        if (!deleteFiles || !storedEntry?.filePath) return;
        const absFile = path.resolve(storedEntry.filePath);
        if (isSubPath(absTorrentsDir, absFile) && fs.existsSync(absFile)) {
          try {
            fs.rmSync(absFile, { recursive: true, force: true });
          } catch (err) {
            pushMonitorLog("warn", "CLEANUP", `No se pudo borrar archivo residual: ${err.message}`);
          }
        }
      };

      if (!target) {
        cleanupStoredPath();
        return resolve(Boolean(storedEntry));
      }

      client.remove(target, { destroyStore: deleteFiles }, (err) => {
        if (err) {
          pushMonitorLog("warn", "REMOVE", `Aviso retirando torrent: ${err.message}`);
        }
        cleanupStoredPath();
        pushMonitorLog(
          "info",
          "REMOVED",
          `Bobina retirada del enjambre: ${normalizedHash.slice(0, 12)}...`
        );
        events.emit("torrent:removed", { infoHash: normalizedHash });
        resolve(true);
      });
    });
  }

  /**
   * Restaura al arrancar todas las bobinas registradas previamente en disco.
   */
  async function restorePersistedTorrents() {
    const entries = registry.listAll();
    if (entries.length === 0) return 0;

    let restored = 0;
    for (const entry of entries) {
      try {
        const alreadyActive = findActiveTorrent(entry.infoHash);
        if (alreadyActive) {
          attachWireTracking(alreadyActive);
          continue;
        }

        if (entry.filePath && fs.existsSync(entry.filePath) && fs.statSync(entry.filePath).isFile()) {
          await seedLocalFile(entry.filePath, {
            name: entry.name,
            creatorWallet: entry.creatorWallet,
            role: entry.role,
            copyToStore: false
          });
          restored++;
        } else if (entry.magnetURI && extractBtihFromMagnet(entry.magnetURI)) {
          await addMagnetToNode(entry.magnetURI, {
            role: entry.role,
            creatorWallet: entry.creatorWallet,
            name: entry.name
          });
          restored++;
        }
      } catch (err) {
        pushMonitorLog("warn", "RESTORE", `No se pudo restaurar "${entry.name}": ${err.message}`);
      }
    }
    return restored;
  }

  /**
   * Telemetría detallada de enjambres activos y logs recientes para la API HTTP y el navegador.
   */
  function getSwarmTelemetry() {
    const torrents = client.torrents
      .filter((t) => Boolean(normalizeInfoHash(t?.infoHash)))
      .map((t) => {
        const hash = normalizeInfoHash(t.infoHash);
        const meta = registry.get(hash) || {};
        const peersSnapshot = wireManager?.getSwarmSnapshot
          ? wireManager.getSwarmSnapshot(hash)
          : [];

        const sizeBytes = t.length || meta.sizeBytes || 0;
        const downloadedBytes = t.downloaded || 0;

        return {
          infoHash: hash,
          name: t.name || meta.name || hash.slice(0, 12),
          role: meta.role || "REEL",
          magnetURI: meta.magnetURI || t.magnetURI || "",
          creatorWallet: meta.creatorWallet || "",
          sizeBytes,
          sizeMB: Number((sizeBytes / (1024 * 1024)).toFixed(2)),
          downloadedMB: Number((downloadedBytes / (1024 * 1024)).toFixed(2)),
          progress: Number(((t.progress || 0) * 100).toFixed(1)),
          done: Boolean(t.done || t.progress >= 1),
          numPeers: t.numPeers || 0,
          verifiedPeers: peersSnapshot.filter((p) => Boolean(p.wallet || p.pgpFingerprint)).length,
          downloadSpeedKB: Number(((t.downloadSpeed || 0) / 1024).toFixed(1)),
          uploadSpeedKB: Number(((t.uploadSpeed || 0) / 1024).toFixed(1)),
          uploadedChunks16KB: Math.round((t.uploaded || 0) / WIRE_CHUNK_BYTES),
          downloadedChunks16KB: Math.round(downloadedBytes / WIRE_CHUNK_BYTES),
          paused: Boolean(t.paused),
          peers: peersSnapshot
        };
      });

    return {
      running: !client.destroyed,
      activeTorrents: torrents.length,
      totalPeers: torrents.reduce((acc, item) => acc + item.numPeers, 0),
      downloadSpeedKB: Number(((client.downloadSpeed || 0) / 1024).toFixed(1)),
      uploadSpeedKB: Number(((client.uploadSpeed || 0) / 1024).toFixed(1)),
      torrents,
      logs: monitorLogs.slice(-30)
    };
  }

  function stop() {
    return new Promise((resolve) => {
      if (client.destroyed) return resolve();

      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(forceTimer);
        console.log("[PTQVI SEEDER] Motor WebTorrent detenido limpiamente.");
        resolve();
      };

      const forceTimer = setTimeout(done, 4000);
      client.destroy(done);
    });
  }

  return {
    client,
    events,
    findActiveTorrent,
    seedLocalFile,
    addMagnetToNode,
    removeTorrent,
    restorePersistedTorrents,
    getSwarmTelemetry,
    getRecentLogs: () => [...monitorLogs],
    stop
  };
}
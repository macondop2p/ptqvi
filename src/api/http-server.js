/* ========================================================================
   PTQVI NODE — SERVIDOR API REST E INTERFAZ WEB DE LA TULPA (PUERTO 9000)
   ubicacion: src/api/http-server.js
   ======================================================================== */

import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_UI_DIR = path.resolve(__dirname, "../../ui");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json; charset=utf-8"
};

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

function sendJson(res, statusCode, payload) {
  if (res.headersSent) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "X-Content-Type-Options": "nosniff"
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];

    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new HttpError(413, "El cuerpo JSON excede el tamaño máximo permitido."));
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf-8")));
      } catch {
        reject(new HttpError(400, "JSON inválido en el cuerpo de la petición."));
      }
    });

    req.on("error", reject);
  });
}

function sanitizeUploadFilename(rawName) {
  const base = path.basename(String(rawName || "").trim());
  const cleaned = base.replace(/[^\w.\-() ]+/g, "_").trim();
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : `rollo_${Date.now()}.bin`;
}

function isLoopbackAddress(remoteAddress = "") {
  const addr = String(remoteAddress).trim();
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

/**
 * Parser streaming de multipart/form-data sin dependencias externas.
 * Escribe el archivo directamente en disco con backpressure real (O(1) de RAM).
 */
function parseMultipartUpload(req, targetDir, maxBytes = 2 * 1024 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const contentType = req.headers["content-type"] || "";
    const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
    if (!boundaryMatch) {
      return reject(new HttpError(400, "Encabezado Content-Type multipart/form-data inválido."));
    }

    const boundaryStr = `--${boundaryMatch[1] || boundaryMatch[2]}`;
    const boundaryBuf = Buffer.from(boundaryStr);
    const nextBoundaryBuf = Buffer.from(`\r\n${boundaryStr}`);
    const headerSepBuf = Buffer.from("\r\n\r\n");

    const fields = {};
    let savedFile = null;
    let activeFileStream = null;
    let activeFieldName = "";
    let activeFieldChunks = [];
    let activeFieldBytes = 0;
    let state = "PREAMBLE";
    let carry = Buffer.alloc(0);
    let totalBytes = 0;
    let settled = false;

    const cleanupPartialFile = () => {
      if (activeFileStream) {
        try {
          activeFileStream.destroy();
        } catch {}
        activeFileStream = null;
      }
      if (savedFile?.savedPath && fs.existsSync(savedFile.savedPath)) {
        try {
          fs.unlinkSync(savedFile.savedPath);
        } catch {}
      }
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanupPartialFile();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const writeWithBackpressure = async (stream, chunk) => {
      if (!stream.write(chunk)) {
        req.pause();
        await new Promise((res) => stream.once("drain", res));
        if (!settled && !req.destroyed) req.resume();
      }
    };

    const closeCurrentPart = () => {
      if (activeFileStream) {
        const streamToClose = activeFileStream;
        activeFileStream = null;
        return new Promise((res) => streamToClose.end(res));
      }
      if (activeFieldName) {
        fields[activeFieldName] = Buffer.concat(activeFieldChunks).toString("utf-8").trim();
        activeFieldName = "";
        activeFieldChunks = [];
        activeFieldBytes = 0;
      }
      return Promise.resolve();
    };

    const processBuffer = async () => {
      while (carry.length > 0 && state !== "DONE" && !settled) {
        if (state === "PREAMBLE") {
          const idx = carry.indexOf(boundaryBuf);
          if (idx === -1) {
            if (carry.length > boundaryBuf.length) {
              carry = carry.subarray(carry.length - boundaryBuf.length);
            }
            break;
          }
          const after = idx + boundaryBuf.length;
          if (carry.length < after + 2) break;

          if (carry[after] === 45 && carry[after + 1] === 45) {
            state = "DONE";
            carry = Buffer.alloc(0);
            break;
          }
          if (carry[after] === 13 && carry[after + 1] === 10) {
            carry = carry.subarray(after + 2);
            state = "HEADERS";
          } else {
            carry = carry.subarray(after);
          }
        } else if (state === "HEADERS") {
          const headerEnd = carry.indexOf(headerSepBuf);
          if (headerEnd === -1) {
            if (carry.length > 65536) {
              throw new HttpError(400, "Cabeceras de parte multipart demasiado grandes.");
            }
            break;
          }

          const headersText = carry.subarray(0, headerEnd).toString("utf-8");
          carry = carry.subarray(headerEnd + 4);

          const nameMatch = headersText.match(/name="([^"]+)"/i);
          const filenameMatch = headersText.match(/filename="([^"]*)"/i);
          const fieldName = nameMatch ? nameMatch[1] : "";

          if (filenameMatch && filenameMatch[1]) {
            let safeFilename = sanitizeUploadFilename(filenameMatch[1]);
            fs.mkdirSync(targetDir, { recursive: true });
            let destPath = path.join(targetDir, safeFilename);
            if (fs.existsSync(destPath)) {
              const ext = path.extname(safeFilename);
              const stem = path.basename(safeFilename, ext);
              safeFilename = `${stem}_${Date.now()}${ext}`;
              destPath = path.join(targetDir, safeFilename);
            }
            activeFileStream = fs.createWriteStream(destPath);
            activeFileStream.on("error", fail);
            savedFile = {
              fieldName,
              originalName: filenameMatch[1],
              savedPath: destPath,
              sizeBytes: 0
            };
          } else {
            activeFieldName = fieldName;
            activeFieldChunks = [];
            activeFieldBytes = 0;
          }

          state = "BODY";
        } else if (state === "BODY") {
          const bIdx = carry.indexOf(nextBoundaryBuf);
          if (bIdx !== -1) {
            const bodyChunk = carry.subarray(0, bIdx);
            if (bodyChunk.length > 0) {
              if (activeFileStream) {
                savedFile.sizeBytes += bodyChunk.length;
                await writeWithBackpressure(activeFileStream, bodyChunk);
              } else if (activeFieldName) {
                activeFieldBytes += bodyChunk.length;
                if (activeFieldBytes > 1024 * 1024) {
                  throw new HttpError(413, "Campo de formulario multipart excede 1 MB.");
                }
                activeFieldChunks.push(bodyChunk);
              }
            }

            await closeCurrentPart();

            const after = bIdx + nextBoundaryBuf.length;
            if (carry.length < after + 2) {
              carry = carry.subarray(bIdx);
              break;
            }

            if (carry[after] === 45 && carry[after + 1] === 45) {
              state = "DONE";
              carry = Buffer.alloc(0);
              break;
            }
            if (carry[after] === 13 && carry[after + 1] === 10) {
              carry = carry.subarray(after + 2);
              state = "HEADERS";
            } else {
              carry = carry.subarray(after);
            }
          } else {
            const keepTail = nextBoundaryBuf.length;
            if (carry.length <= keepTail) break;

            const safeChunk = carry.subarray(0, carry.length - keepTail);
            carry = carry.subarray(carry.length - keepTail);

            if (activeFileStream) {
              savedFile.sizeBytes += safeChunk.length;
              await writeWithBackpressure(activeFileStream, safeChunk);
            } else if (activeFieldName) {
              activeFieldBytes += safeChunk.length;
              if (activeFieldBytes > 1024 * 1024) {
                throw new HttpError(413, "Campo de formulario multipart excede 1 MB.");
              }
              activeFieldChunks.push(safeChunk);
            }
            break;
          }
        }
      }
    };

    let processingChain = Promise.resolve();

    req.on("data", (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        req.destroy();
        fail(new HttpError(413, "El archivo subido supera el límite permitido (2 GB)."));
        return;
      }

      processingChain = processingChain
        .then(async () => {
          if (settled) return;
          carry = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
          await processBuffer();
        })
        .catch(fail);
    });

    req.on("end", () => {
      processingChain
        .then(async () => {
          if (settled) return;
          await closeCurrentPart();
          if (state !== "DONE") {
            throw new HttpError(400, "Carga multipart incompleta: falta el delimitador de cierre.");
          }
          settled = true;
          resolve({ fields, file: savedFile });
        })
        .catch(fail);
    });

    req.on("error", fail);
    req.on("aborted", () => fail(new Error("Subida cancelada por el cliente.")));
    req.on("close", () => {
      if (!settled && !req.readableEnded) {
        fail(new Error("Conexión cerrada antes de completar la subida."));
      }
    });
  });
}

function timingSafeTokenMatch(provided, expected) {
  const a = Buffer.from(String(provided || ""), "utf-8");
  const b = Buffer.from(String(expected || ""), "utf-8");
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Inicia el servidor HTTP local de PTQVI (API REST + Interfaz Gráfica de La Tulpa).
 */
export function startPtqviHttpServer({
  config = {},
  paths = {},
  tracker = null,
  seederEngine = null,
  wireManager = null,
  paymentEngine = null,
  nanoBridge = null,
  trustVerifier = null,
  uiDir = ""
} = {}) {
  const port = Number(config?.network?.apiHttpPort) || 9000;
  const host = config?.network?.host || "0.0.0.0";
  const adminToken = process.env.PTQVI_ADMIN_TOKEN || config?.network?.adminToken || "";
  const allowedOrigins = Array.isArray(config?.network?.allowedOrigins)
    ? config.network.allowedOrigins
    : [];
  const resolvedUiDir = path.resolve(uiDir || paths.absUi || DEFAULT_UI_DIR);
  const startTimeMs = Date.now();

  // Registro anti-replay de txHash ya utilizados para replicación pagada
  const dataDir = paths.absData || path.resolve("./data");
  const consumedTxFile = path.join(dataDir, "consumed-replication-txs.json");
  const consumedTxHashes = new Set();
  try {
    if (fs.existsSync(consumedTxFile)) {
      const savedList = JSON.parse(fs.readFileSync(consumedTxFile, "utf-8"));
      if (Array.isArray(savedList)) {
        savedList.forEach((h) => consumedTxHashes.add(String(h).toUpperCase()));
      }
    }
  } catch {}

  function markTxHashConsumed(txHash) {
    if (!txHash) return;
    consumedTxHashes.add(txHash);
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(consumedTxFile, JSON.stringify([...consumedTxHashes], null, 2));
    } catch {}
  }

  function applyCorsHeaders(req, res) {
    const origin = req.headers.origin;
    if (origin) {
      const isLocalOrigin = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin);
      if (isLocalOrigin || allowedOrigins.includes(origin)) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
      }
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, POST, DELETE, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, X-PTQVI-Token, X-Admin-Secret"
    );
  }

  function hasValidAdminToken(req) {
    if (!adminToken) return false;
    const headerToken =
      req.headers["x-ptqvi-token"] ||
      req.headers["x-admin-secret"] ||
      (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    return timingSafeTokenMatch(headerToken, adminToken);
  }

  function isAuthorizedAdminMutation(req) {
    if (adminToken) {
      return hasValidAdminToken(req);
    }
    // Sin token configurado: permitir solo desde localhost (loopback)
    return isLoopbackAddress(req.socket?.remoteAddress);
  }

  async function verifyPaymentWithRetry(txHash, nodeWallet, { maxAttempts = 5, delayMs = 1200 } = {}) {
    let lastResult = { verified: false, reason: "Sin respuesta del nodo RPC." };
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        lastResult = await nanoBridge.verifyOnChainReceipt(txHash, nodeWallet);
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

  async function serveStaticUi(req, res, pathname) {
    try {
      await fsp.access(resolvedUiDir);
    } catch {
      sendJson(res, 200, {
        node: config.nodeName || "PTQVI-NODE",
        message: "API PTQVI activa. Coloca los archivos de interfaz gráfica en ./ui/ para abrir La Tulpa."
      });
      return;
    }

    const relativePath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const resolvedPath = path.resolve(resolvedUiDir, relativePath);

    if (resolvedPath !== resolvedUiDir && !resolvedPath.startsWith(resolvedUiDir + path.sep)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Acceso denegado.");
      return;
    }

    let targetFile = resolvedPath;
    let stat = await fsp.stat(targetFile).catch(() => null);

    if (!stat || stat.isDirectory()) {
      if (path.extname(relativePath)) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(`Recurso estático no encontrado: ${relativePath}`);
        return;
      }
      targetFile = path.join(resolvedUiDir, "index.html");
      stat = await fsp.stat(targetFile).catch(() => null);
    }

    if (!stat || !stat.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Archivo index.html no encontrado en ./ui/.");
      return;
    }

    const ext = path.extname(targetFile).toLowerCase();
    const contentType = MIME_TYPES[ext] || "application/octet-stream";

    const responseHeaders = {
      "Content-Type": contentType,
      "Content-Length": stat.size,
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff"
    };

    if (ext === ".html") {
      responseHeaders["Content-Security-Policy"] =
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' ws://127.0.0.1:* ws://localhost:* http://127.0.0.1:* http://localhost:*";
    }

    res.writeHead(200, responseHeaders);

    if (req.method === "HEAD") {
      res.end();
      return;
    }

    const stream = fs.createReadStream(targetFile);
    stream.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      }
      res.end();
    });
    stream.pipe(res);
  }

  async function resolveTorrentFromRequest(req) {
    const body = await readJsonBody(req);
    const targetId = String(body.infoHash || body.magnetURI || "").trim();
    if (!targetId) return { body, torrent: null, targetId: "" };

    const torrent = seederEngine.findActiveTorrent
      ? seederEngine.findActiveTorrent(targetId)
      : await seederEngine.client?.get?.(targetId);

    return { body, torrent, targetId };
  }

  const server = http.createServer(async (req, res) => {
    applyCorsHeaders(req, res);

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    let pathname = "/";
    try {
      const parsedUrl = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
      pathname = parsedUrl.pathname;
    } catch {
      sendJson(res, 400, { ok: false, error: "URL de petición malformada." });
      return;
    }

    if (!pathname.startsWith("/api")) {
      await serveStaticUi(req, res, pathname);
      return;
    }

    try {
      /* ------------------------------------------------------------------
         1. TELEMETRÍA GLOBAL DE LA TULPA (GET /api/status)
         ------------------------------------------------------------------ */
      if (req.method === "GET" && (pathname === "/api/status" || pathname === "/api/health")) {
        const trackerStats = tracker?.getStats ? tracker.getStats() : { running: false };
        const swarmStats = seederEngine?.getSwarmTelemetry
          ? seederEngine.getSwarmTelemetry()
          : { running: false };
        const trustStats = trustVerifier?.getTrustSummary ? trustVerifier.getTrustSummary() : {};
        const nodeWallet = nanoBridge?.getActiveWalletAddress
          ? nanoBridge.getActiveWalletAddress()
          : "";

        let nanoHealth = { connected: false, blocksChecked: 0, blocksUnchecked: 0, balanceXno: 0 };
        if (nanoBridge?.callRpc) {
          try {
            const rpcWithTimeout = (method, params = {}) =>
              Promise.race([
                nanoBridge.callRpc(method, params),
                new Promise((_, rej) => setTimeout(() => rej(new Error("RPC timeout")), 1500))
              ]);

            const blockCount = await rpcWithTimeout("block_count");
            nanoHealth.connected = true;
            nanoHealth.blocksChecked = Number(blockCount.count || 0);
            nanoHealth.blocksUnchecked = Number(blockCount.unchecked || 0);

            if (nodeWallet) {
              const accInfo = await rpcWithTimeout("account_info", { account: nodeWallet });
              const microXno = BigInt(accInfo.balance || "0") / 1000000000000000000000000n;
              nanoHealth.balanceXno = Number(microXno) / 1e6;
            }
          } catch {}
        }

        const tulpaState = {
          stoneWebTorrent: Boolean(swarmStats.running),
          stoneNanoRpc: Boolean(nanoHealth.connected),
          stonePgp: Boolean(trustStats.adminFingerprint),
          flameBlueRouting: Boolean(trackerStats.running && swarmStats.running),
          flameYellowAllies: Number(swarmStats.totalPeers || 0) > 0
        };

        sendJson(res, 200, {
          ok: true,
          nodeName: config.nodeName || "PTQVI-NODE",
          platform: `${process.platform}-${process.arch}`,
          uptimeSeconds: Math.floor((Date.now() - startTimeMs) / 1000),
          tulpa: tulpaState,
          tracker: trackerStats,
          p2p: {
            activeTorrents: swarmStats.activeTorrents || 0,
            connectedPeers: swarmStats.totalPeers || 0,
            downloadSpeedKB: swarmStats.downloadSpeedKB || 0,
            uploadSpeedKB: swarmStats.uploadSpeedKB || 0,
            uploadSpeedMbps: Number((((swarmStats.uploadSpeedKB || 0) * 8) / 1024).toFixed(2)),
            downloadSpeedMbps: Number((((swarmStats.downloadSpeedKB || 0) * 8) / 1024).toFixed(2)),
            torrents: swarmStats.torrents || []
          },
          nano: {
            walletAddress: nodeWallet,
            ...nanoHealth
          },
          pgp: trustStats
        });
        return;
      }

      /* ------------------------------------------------------------------
         2. LISTADO DE ENJAMBRES Y PEERS BEP-10 (GET /api/torrents y /api/peers)
         ------------------------------------------------------------------ */
      if (req.method === "GET" && pathname === "/api/torrents") {
        const telemetry = seederEngine?.getSwarmTelemetry
          ? seederEngine.getSwarmTelemetry()
          : { torrents: [] };
        sendJson(res, 200, { ok: true, ...telemetry });
        return;
      }

      if (req.method === "GET" && pathname === "/api/peers") {
        const telemetry = seederEngine?.getSwarmTelemetry
          ? seederEngine.getSwarmTelemetry()
          : { torrents: [] };
        const peers = [];
        for (const t of telemetry.torrents || []) {
          for (const p of t.peers || []) {
            peers.push({ infoHash: t.infoHash, torrentName: t.name, ...p });
          }
        }
        sendJson(res, 200, { ok: true, count: peers.length, peers });
        return;
      }

      /* ------------------------------------------------------------------
         3. REPLICACIÓN DIRECTA PAGADA (POST /api/torrents/replicate)
         Autorizada por pago on-chain verificado (con reintentos RPC) o adminToken
         ------------------------------------------------------------------ */
      if (req.method === "POST" && pathname === "/api/torrents/replicate") {
        if (!seederEngine) {
          throw new HttpError(503, "Motor Seeder no inicializado.");
        }

        const body = await readJsonBody(req);
        const magnet = String(body.magnetURI || body.magnetUri || body.magnet || "").trim();
        if (!magnet || !magnet.startsWith("magnet:?xt=urn:btih:")) {
          throw new HttpError(400, "magnetURI inválido o ausente.");
        }

        const nodeWallet = nanoBridge?.getActiveWalletAddress
          ? nanoBridge.getActiveWalletAddress()
          : "";
        const txHash = String(body.payment?.txHash || "").trim().toUpperCase();
        const isAdminBypass = hasValidAdminToken(req);

        if (nodeWallet && !isAdminBypass) {
          if (!/^[0-9A-F]{64}$/.test(txHash)) {
            sendJson(res, 402, {
              ok: false,
              error: `Pago requerido: envía XNO a ${nodeWallet} y adjunta payment.txHash válido (64 hex).`
            });
            return;
          }

          if (consumedTxHashes.has(txHash)) {
            sendJson(res, 402, {
              ok: false,
              error: `El txHash ${txHash} ya fue utilizado previamente en otra orden de replicación.`
            });
            return;
          }

          if (typeof nanoBridge?.verifyOnChainReceipt !== "function") {
            throw new HttpError(503, "Puente RPC de verificación Nano no disponible.");
          }

          const verification = await verifyPaymentWithRetry(txHash, nodeWallet, {
            maxAttempts: 5,
            delayMs: 1200
          });

          if (!verification?.verified) {
            sendJson(res, 402, {
              ok: false,
              error: `El txHash ${txHash} no pudo verificarse hacia ${nodeWallet} (${verification?.reason || "bloque no encontrado o no confirmado en RPC"}).`
            });
            return;
          }

          markTxHashConsumed(txHash);

          if (typeof nanoBridge?.sweepReceivableBlocks === "function") {
            nanoBridge.sweepReceivableBlocks().catch(() => {});
          }
        }

        const added = await seederEngine.addMagnetToNode(magnet, {
          role: body.role || "REEL",
          creatorWallet: body.creatorWallet || ""
        });

        if (paymentEngine?.setTorrentEconomicPolicy && added?.infoHash) {
          paymentEngine.setTorrentEconomicPolicy(added.infoHash, {
            creatorWallet: body.creatorWallet || "",
            pricePerChunkXno:
              Number(body.pricePerChunkXno) > 0 ? Number(body.pricePerChunkXno) : undefined,
            isCommunityFree: !body.creatorWallet
          });
        }

        console.log(
          `[PTQVI REPLICATE] Descarga directa iniciada: "${body.title || added.name}" (${added.infoHash.slice(0, 12)}...) | TX: ${txHash || "ADMIN_TOKEN"}`
        );

        sendJson(res, 200, {
          ok: true,
          status: "DOWNLOADING",
          infoHash: added.infoHash,
          name: added.name,
          magnetURI: added.magnetURI,
          verifiedTxHash: txHash || null
        });
        return;
      }

      /* ------------------------------------------------------------------
         4. VERIFICACIÓN DE AUTORIZACIÓN ADMINISTRATIVA PARA MUTACIONES
         ------------------------------------------------------------------ */
      if (req.method !== "GET" && req.method !== "HEAD" && !isAuthorizedAdminMutation(req)) {
        sendJson(res, 401, {
          ok: false,
          error: adminToken
            ? "Token de administración PTQVI requerido."
            : "Mutación bloqueada: configura PTQVI_ADMIN_TOKEN para acceso remoto."
        });
        return;
      }

      /* ------------------------------------------------------------------
         5. SUBIR Y SEMBRAR ARCHIVO (POST /api/upload-seed)
         ------------------------------------------------------------------ */
      if (req.method === "POST" && pathname === "/api/upload-seed") {
        if (!seederEngine) throw new HttpError(503, "Motor Seeder no inicializado.");

        const torrentsDir = paths.absTorrents || path.resolve("./data/torrents");
        const { fields, file } = await parseMultipartUpload(req, torrentsDir);
        if (!file) throw new HttpError(400, "No se adjuntó ningún archivo para sembrar.");

        try {
          const seeded = await seederEngine.seedLocalFile(file.savedPath, {
            name: fields.title || fields.name || file.originalName,
            creatorWallet: fields.creatorWallet || "",
            role: fields.role || "REEL",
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
          if (file.savedPath && fs.existsSync(file.savedPath)) {
            try {
              fs.unlinkSync(file.savedPath);
            } catch {}
          }
          throw seedErr;
        }
        return;
      }

      /* ------------------------------------------------------------------
         6. SEMBRAR ARCHIVO LOCAL EXISTENTE EN DISCO (POST /api/torrents/seed)
         ------------------------------------------------------------------ */
      if (
        req.method === "POST" &&
        (pathname === "/api/torrents/seed" || pathname === "/api/torrents/start_seed")
      ) {
        if (!seederEngine) throw new HttpError(503, "Motor Seeder no inicializado.");

        const body = await readJsonBody(req);
        if (!body.filePath) throw new HttpError(400, "El campo 'filePath' es obligatorio.");

        const seeded = await seederEngine.seedLocalFile(body.filePath, {
          name: body.name || "",
          creatorWallet: body.creatorWallet || "",
          role: body.role || "REEL",
          copyToStore: body.copyToStore !== false
        });

        sendJson(res, 200, {
          ok: true,
          infoHash: seeded.infoHash,
          magnetURI: seeded.magnetURI,
          name: seeded.name
        });
        return;
      }

      /* ------------------------------------------------------------------
         7. AÑADIR MAGNET PARA REPLICACIÓN / MINGA (POST /api/torrents/add)
         ------------------------------------------------------------------ */
      if (
        req.method === "POST" &&
        (pathname === "/api/torrents/add" || pathname === "/api/torrents/add_magnet_leech")
      ) {
        if (!seederEngine) throw new HttpError(503, "Motor Seeder no inicializado.");

        const body = await readJsonBody(req);
        const magnet = String(body.magnetURI || body.magnetUri || body.magnet || "").trim();
        if (!magnet) throw new HttpError(400, "El campo 'magnetURI' es obligatorio.");

        const added = await seederEngine.addMagnetToNode(magnet, {
          role: body.role || "REEL",
          creatorWallet: body.creatorWallet || ""
        });

        sendJson(res, 200, {
          ok: true,
          infoHash: added.infoHash,
          name: added.name,
          magnetURI: added.magnetURI
        });
        return;
      }

      /* ------------------------------------------------------------------
         8. PAUSAR, REANUDAR O ELIMINAR TORRENT
         ------------------------------------------------------------------ */
      if (
        req.method === "POST" &&
        (pathname === "/api/torrents/pause" || pathname === "/api/torrents/pause_torrent")
      ) {
        if (!seederEngine) throw new HttpError(503, "Motor Seeder no inicializado.");
        const { torrent } = await resolveTorrentFromRequest(req);
        if (!torrent) throw new HttpError(404, "Torrent no encontrado.");

        torrent.pause();
        sendJson(res, 200, {
          ok: true,
          infoHash: String(torrent.infoHash || "").toLowerCase(),
          paused: true
        });
        return;
      }

      if (
        req.method === "POST" &&
        (pathname === "/api/torrents/resume" || pathname === "/api/torrents/resume_torrent")
      ) {
        if (!seederEngine) throw new HttpError(503, "Motor Seeder no inicializado.");
        const { torrent } = await resolveTorrentFromRequest(req);
        if (!torrent) throw new HttpError(404, "Torrent no encontrado.");

        torrent.resume();
        sendJson(res, 200, {
          ok: true,
          infoHash: String(torrent.infoHash || "").toLowerCase(),
          paused: false
        });
        return;
      }

      if (
        (req.method === "POST" &&
          (pathname === "/api/torrents/remove" || pathname === "/api/torrents/remove_torrent")) ||
        (req.method === "DELETE" && pathname.startsWith("/api/torrents/"))
      ) {
        if (!seederEngine) throw new HttpError(503, "Motor Seeder no inicializado.");

        const body = req.method === "POST" ? await readJsonBody(req) : {};
        const pathHash =
          req.method === "DELETE"
            ? decodeURIComponent(pathname.slice("/api/torrents/".length))
            : "";
        const targetId = body.infoHash || body.magnetURI || pathHash;

        if (!targetId) throw new HttpError(400, "Se requiere 'infoHash' para eliminar la bobina.");

        const removed = await seederEngine.removeTorrent(targetId, {
          deleteFiles: Boolean(body.deleteFiles)
        });
        sendJson(res, 200, { ok: true, removed });
        return;
      }

      /* ------------------------------------------------------------------
         9. LIQUIDACIÓN Y EMBOLSADO NANO XNO BAJO DEMANDA
         ------------------------------------------------------------------ */
      if (req.method === "POST" && pathname === "/api/nano/settle") {
        const txs = paymentEngine?.settlePendingChunks
          ? await paymentEngine.settlePendingChunks()
          : [];
        sendJson(res, 200, { ok: true, settledCount: txs.length, transactions: txs });
        return;
      }

      if (req.method === "POST" && pathname === "/api/nano/pocket") {
        const pocketed = nanoBridge?.sweepReceivableBlocks
          ? await nanoBridge.sweepReceivableBlocks()
          : 0;
        sendJson(res, 200, { ok: true, pocketedCount: pocketed });
        return;
      }

      /* ------------------------------------------------------------------
         10. GOBERNANZA PGP: MINGUEROS Y LA MITA (/api/trust/*)
         ------------------------------------------------------------------ */
      if (req.method === "GET" && pathname === "/api/trust") {
        const summary = trustVerifier?.getTrustSummary ? trustVerifier.getTrustSummary() : {};
        sendJson(res, 200, { ok: true, ...summary });
        return;
      }

      if (req.method === "POST" && pathname === "/api/trust/register") {
        if (!trustVerifier) throw new HttpError(503, "Verificador PGP no inicializado.");
        const body = await readJsonBody(req);
        const identity = await trustVerifier.registerPublicKey(body.publicKeyArmored, {
          alias: body.alias || "",
          initialRole: body.initialRole
        });
        sendJson(res, 200, { ok: true, identity });
        return;
      }

      if (req.method === "POST" && pathname === "/api/trust/endorse") {
        if (!trustVerifier) throw new HttpError(503, "Verificador PGP no inicializado.");
        const body = await readJsonBody(req);
        const result = await trustVerifier.submitMingueroEndorsement(body);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (req.method === "POST" && pathname === "/api/trust/mita") {
        if (!trustVerifier) throw new HttpError(503, "Verificador PGP no inicializado.");
        const body = await readJsonBody(req);
        const record = trustVerifier.assignMitaSentence(body.pgpFingerprint, {
          reason: body.reason,
          requiredChunks16KB: Number(body.requiredChunks16KB) || 65536,
          targetInfoHashes: body.targetInfoHashes || []
        });
        sendJson(res, 200, { ok: true, record });
        return;
      }

      sendJson(res, 404, { ok: false, error: `Endpoint no encontrado: ${pathname}` });
    } catch (err) {
      const status = err instanceof HttpError ? err.statusCode : 500;
      console.error(`[PTQVI API ERROR ${status}] ${req.method} ${pathname}:`, err.message);
      sendJson(res, status, { ok: false, error: err.message });
    }
  });

  server.requestTimeout = 0;

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      console.log(`[PTQVI API/UI] Servidor HTTP de La Tulpa activo en http://${host}:${port}`);
      resolve({
        server,
        stop() {
          return new Promise((res) => {
            server.close(() => {
              console.log("[PTQVI API/UI] Servidor HTTP detenido.");
              res();
            });
          });
        }
      });
    });
  });
}
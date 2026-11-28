/* ========================================================================
   PTQVI NODE — SERVIDOR API REST Y INTERFAZ WEB DE LA TULPA (PUERTO 9000)
   ubicacion: src/api/http-server.js
   ======================================================================== */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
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

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body)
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
        reject(new Error("El cuerpo JSON excede el tamaño máximo permitido."));
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf-8")));
      } catch {
        reject(new Error("JSON inválido en el cuerpo de la petición."));
      }
    });

    req.on("error", reject);
  });
}

/**
 * Parser ligero de multipart/form-data sin dependencias externas para /api/upload-seed.
 */
function parseMultipartUpload(req, targetDir, maxBytes = 512 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const contentType = req.headers["content-type"] || "";
    const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
    if (!boundaryMatch) {
      return reject(new Error("Encabezado Content-Type multipart/form-data inválido."));
    }

    const boundary = `--${boundaryMatch[1] || boundaryMatch[2]}`;
    const boundaryBuf = Buffer.from(boundary);
    const chunks = [];
    let totalBytes = 0;

    req.on("data", (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        req.destroy();
        reject(new Error("El archivo subido supera el límite permitido (512 MB)."));
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      try {
        const fullBuffer = Buffer.concat(chunks);
        chunks.length = 0;

        const fields = {};
        let savedFile = null;

        let pos = fullBuffer.indexOf(boundaryBuf);
        while (pos !== -1) {
          const nextPos = fullBuffer.indexOf(boundaryBuf, pos + boundaryBuf.length);
          if (nextPos === -1) break;

          const partStart = pos + boundaryBuf.length + 2;
          const partEnd = nextPos - 2;
          if (partEnd <= partStart) {
            pos = nextPos;
            continue;
          }

          const partBuf = fullBuffer.subarray(partStart, partEnd);
          const headerEnd = partBuf.indexOf(Buffer.from("\r\n\r\n"));
          if (headerEnd === -1) {
            pos = nextPos;
            continue;
          }

          const headersText = partBuf.subarray(0, headerEnd).toString("utf-8");
          const bodyBuf = partBuf.subarray(headerEnd + 4);

          const nameMatch = headersText.match(/name="([^"]+)"/i);
          const filenameMatch = headersText.match(/filename="([^"]*)"/i);
          const fieldName = nameMatch ? nameMatch[1] : "";

          if (filenameMatch && filenameMatch[1]) {
            const safeFilename = path.basename(filenameMatch[1]).replace(/[^\w.\-() ]+/g, "_");
            fs.mkdirSync(targetDir, { recursive: true });
            const destPath = path.join(targetDir, safeFilename);
            fs.writeFileSync(destPath, bodyBuf);
            savedFile = {
              fieldName,
              originalName: filenameMatch[1],
              savedPath: destPath,
              sizeBytes: bodyBuf.length
            };
          } else if (fieldName) {
            fields[fieldName] = bodyBuf.toString("utf-8").trim();
          }

          pos = nextPos;
        }

        resolve({ fields, file: savedFile });
      } catch (err) {
        reject(err);
      }
    });

    req.on("error", reject);
  });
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
  const resolvedUiDir = path.resolve(uiDir || paths.absUi || DEFAULT_UI_DIR);

  const startTimeMs = Date.now();

  function applyCorsHeaders(req, res) {
    const origin = req.headers.origin;
    if (origin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
    } else {
      res.setHeader("Access-Control-Allow-Origin", "*");
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-PTQVI-Token");
  }

  function isAuthorizedMutation(req) {
    if (!adminToken) return true;
    const headerToken =
      req.headers["x-ptqvi-token"] ||
      (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    return headerToken === adminToken;
  }

  function serveStaticUi(req, res, pathname) {
    if (!fs.existsSync(resolvedUiDir)) {
      sendJson(res, 200, {
        node: config.nodeName || "PTQVI-NODE",
        message: "API PTQVI activa. Coloca los archivos de interfaz gráfica en ./ui/ para abrir La Tulpa."
      });
      return;
    }

    const relativePath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const resolvedPath = path.resolve(resolvedUiDir, relativePath);

    // Prevenir Path Traversal fuera de resolvedUiDir
    if (!resolvedPath.startsWith(resolvedUiDir)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Acceso denegado.");
      return;
    }

    let targetFile = resolvedPath;
    if (!fs.existsSync(targetFile) || fs.statSync(targetFile).isDirectory()) {
      // Si solicita un archivo con extensión (.js, .css, .json, etc.) que no existe, devolver 404 real
      if (path.extname(relativePath)) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(`Recurso estático no encontrado: ${relativePath}`);
        return;
      }
      targetFile = path.join(resolvedUiDir, "index.html");
    }

    if (!fs.existsSync(targetFile)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Archivo index.html no encontrado en ./ui/.");
      return;
    }

    const ext = path.extname(targetFile).toLowerCase();
    const contentType = MIME_TYPES[ext] || "application/octet-stream";
    const content = fs.readFileSync(targetFile);

    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": content.length,
      "Cache-Control": "no-cache"
    });
    res.end(content);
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

    // Si no es ruta /api/*, servir interfaz estática de La Tulpa
    if (!pathname.startsWith("/api")) {
      serveStaticUi(req, res, pathname);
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
            const blockCount = await nanoBridge.callRpc("block_count");
            nanoHealth.connected = true;
            nanoHealth.blocksChecked = Number(blockCount.count || 0);
            nanoHealth.blocksUnchecked = Number(blockCount.unchecked || 0);

            if (nodeWallet) {
              const accInfo = await nanoBridge.callRpc("account_info", { account: nodeWallet });
              nanoHealth.balanceXno = Number((Number(accInfo.balance || 0) / 1e30).toFixed(6));
            }
          } catch {
            // El nodo RPC aún no responde o la cuenta no tiene bloque open
          }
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
            downloadSpeedMbps: Number((((swarmStats.downloadSpeedKB || 0) * 8) / 1024).toFixed(2))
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
         3. VERIFICACIÓN DE TOKEN PARA OPERACIONES DE ESCRITURA
         ------------------------------------------------------------------ */
      if (req.method !== "GET" && !isAuthorizedMutation(req)) {
        sendJson(res, 401, { ok: false, error: "Token de administración PTQVI requerido." });
        return;
      }

      /* ------------------------------------------------------------------
         4. SUBIR Y SEMBRAR ARCHIVO DESDE LA UI O NANFLIX ADMIN (POST /api/upload-seed)
         ------------------------------------------------------------------ */
      if (req.method === "POST" && pathname === "/api/upload-seed") {
        if (!seederEngine) {
          sendJson(res, 503, { ok: false, error: "Motor Seeder no inicializado." });
          return;
        }

        const torrentsDir = paths.absTorrents || path.resolve("./data/torrents");
        const { fields, file } = await parseMultipartUpload(req, torrentsDir);
        if (!file) {
          sendJson(res, 400, { ok: false, error: "No se adjuntó ningún archivo para sembrar." });
          return;
        }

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
        return;
      }

      /* ------------------------------------------------------------------
         5. SEMBRAR ARCHIVO LOCAL EXISTENTE EN DISCO (POST /api/torrents/seed)
         ------------------------------------------------------------------ */
      if (
        req.method === "POST" &&
        (pathname === "/api/torrents/seed" || pathname === "/api/torrents/start_seed")
      ) {
        const body = await readJsonBody(req);
        if (!body.filePath) {
          sendJson(res, 400, { ok: false, error: "El campo 'filePath' es obligatorio." });
          return;
        }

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
         6. AÑADIR MAGNET PARA REPLICACIÓN / MINGA (POST /api/torrents/add)
         ------------------------------------------------------------------ */
      if (
        req.method === "POST" &&
        (pathname === "/api/torrents/add" || pathname === "/api/torrents/add_magnet_leech")
      ) {
        const body = await readJsonBody(req);
        const magnet = String(body.magnetURI || body.magnetUri || body.magnet || "").trim();
        if (!magnet) {
          sendJson(res, 400, { ok: false, error: "El campo 'magnetURI' es obligatorio." });
          return;
        }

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
         7. PAUSAR, REANUDAR O ELIMINAR TORRENT
         ------------------------------------------------------------------ */
      if (req.method === "POST" && pathname === "/api/torrents/pause_torrent") {
        const body = await readJsonBody(req);
        const targetId = body.infoHash || body.magnetURI;
        const t = targetId ? seederEngine?.client?.get(targetId) : null;
        if (!t) {
          sendJson(res, 404, { ok: false, error: "Torrent no encontrado." });
          return;
        }
        t.pause();
        sendJson(res, 200, { ok: true, infoHash: t.infoHash, paused: true });
        return;
      }

      if (req.method === "POST" && pathname === "/api/torrents/resume_torrent") {
        const body = await readJsonBody(req);
        const targetId = body.infoHash || body.magnetURI;
        const t = targetId ? seederEngine?.client?.get(targetId) : null;
        if (!t) {
          sendJson(res, 404, { ok: false, error: "Torrent no encontrado." });
          return;
        }
        t.resume();
        sendJson(res, 200, { ok: true, infoHash: t.infoHash, paused: false });
        return;
      }

      if (req.method === "POST" && pathname === "/api/torrents/remove_torrent") {
        const body = await readJsonBody(req);
        const removed = await seederEngine.removeTorrent(body.infoHash || body.magnetURI, {
          deleteFiles: Boolean(body.deleteFiles)
        });
        sendJson(res, 200, { ok: true, removed });
        return;
      }

      /* ------------------------------------------------------------------
         8. LIQUIDACIÓN Y EMBOLSADO NANO XNO BAJO DEMANDA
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
         9. GOBERNANZA PGP: MINGUEROS Y LA MITA (/api/trust/*)
         ------------------------------------------------------------------ */
      if (req.method === "GET" && pathname === "/api/trust") {
        const summary = trustVerifier?.getTrustSummary ? trustVerifier.getTrustSummary() : {};
        sendJson(res, 200, { ok: true, ...summary });
        return;
      }

      if (req.method === "POST" && pathname === "/api/trust/register") {
        const body = await readJsonBody(req);
        const identity = await trustVerifier.registerPublicKey(body.publicKeyArmored, {
          alias: body.alias || "",
          initialRole: body.initialRole
        });
        sendJson(res, 200, { ok: true, identity });
        return;
      }

      if (req.method === "POST" && pathname === "/api/trust/endorse") {
        const body = await readJsonBody(req);
        const result = await trustVerifier.submitMingueroEndorsement(body);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (req.method === "POST" && pathname === "/api/trust/mita") {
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
      console.error(`[PTQVI API ERROR] ${req.method} ${pathname}:`, err.message);
      sendJson(res, 400, { ok: false, error: err.message });
    }
  });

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
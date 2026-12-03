/* ========================================================================
   PTQVI NODE — SERVIDOR API REST E INTERFAZ WEB DE LA TULPA (PUERTO 9000)
   ubicacion: src/api/http-server.js
   ======================================================================== */

import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HttpError, sendJson, createSecurityHelpers } from "./http-utils.js";
import { createStaticUiHandler } from "./static-ui.js";
import { createTorrentRoutesHandler } from "./routes-torrents.js";
import { createGovernanceRoutesHandler } from "./routes-governance.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_UI_DIR = path.resolve(__dirname, "../../ui");

function isApiPathname(pathname) {
  return pathname === "/api" || pathname.startsWith("/api/");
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
  const host = String(config?.network?.host || "0.0.0.0").trim();
  const adminToken = String(
    process.env.PTQVI_ADMIN_TOKEN || config?.network?.adminToken || ""
  ).trim();

  const rawOrigins =
    config?.network?.allowedOrigins ?? config?.network?.corsAllowedOrigins ?? [];
  const allowedOrigins = Array.isArray(rawOrigins) ? rawOrigins : [];

  const resolvedUiDir = path.resolve(uiDir || paths.absUi || DEFAULT_UI_DIR);
  const startTimeMs = Date.now();

  const { applyCorsHeaders, hasValidAdminToken, isAuthorizedAdminMutation } =
    createSecurityHelpers({ adminToken, allowedOrigins });

  const serveStaticUi = createStaticUiHandler({
    resolvedUiDir,
    nodeName: config.nodeName || "PTQVI-NODE"
  });

  const { handlePublicTorrentRoutes, handleAdminTorrentRoutes } =
    createTorrentRoutesHandler({
      config,
      paths,
      seederEngine,
      paymentEngine,
      nanoBridge,
      hasValidAdminToken
    });

  const { handlePublicGovernanceRoutes, handleAdminGovernanceRoutes } =
    createGovernanceRoutesHandler({
      config,
      startTimeMs,
      tracker,
      seederEngine,
      wireManager,
      paymentEngine,
      nanoBridge,
      trustVerifier
    });

  const server = http.createServer(async (req, res) => {
    try {
      applyCorsHeaders(req, res);

      if (req.method === "OPTIONS") {
        // Garantizar que el navegador autorice X-PTQVI-Token en peticiones cross-origin (puerto 80 -> 9000)
        const existingAllowHeaders = String(res.getHeader("Access-Control-Allow-Headers") || "");
        if (!existingAllowHeaders.toLowerCase().includes("x-ptqvi-token")) {
          res.setHeader(
            "Access-Control-Allow-Headers",
            existingAllowHeaders
              ? `${existingAllowHeaders}, Content-Type, X-PTQVI-Token`
              : "Content-Type, X-PTQVI-Token"
          );
        }
        res.writeHead(204);
        res.end();
        return;
      }

      let pathname = "/";
      try {
        const parsedUrl = new URL(req.url || "/", "http://ptqvi.local");
        pathname = parsedUrl.pathname;
      } catch {
        sendJson(res, 400, { ok: false, error: "URL de petición malformada." });
        return;
      }

      // 1. Interfaz web estática de La Tulpa (rutas fuera de /api)
      if (!isApiPathname(pathname)) {
        await serveStaticUi(req, res, pathname);
        return;
      }

      // 2. Rutas públicas de telemetría, torrents, peers y replicación pagada on-chain
      if (await handlePublicGovernanceRoutes(req, res, pathname)) return;
      if (await handlePublicTorrentRoutes(req, res, pathname)) return;

      // 3. Guardia de autorización administrativa para mutaciones y endpoints privados
      const isMutation = req.method !== "GET" && req.method !== "HEAD";
      const isAuthorized = isMutation
        ? isAuthorizedAdminMutation(req)
        : hasValidAdminToken(req);

      if (!isAuthorized) {
        sendJson(res, 401, {
          ok: false,
          error: adminToken
            ? "Token de administración PTQVI requerido."
            : "Acceso administrativo bloqueado: configura PTQVI_ADMIN_TOKEN."
        });
        return;
      }

      // 4. Rutas administrativas de siembra, control de enjambre, Nano y PGP
      if (await handleAdminTorrentRoutes(req, res, pathname)) return;
      if (await handleAdminGovernanceRoutes(req, res, pathname)) return;

      sendJson(res, 404, { ok: false, error: `Endpoint no encontrado: ${pathname}` });
    } catch (err) {
      const status =
        err instanceof HttpError || Number.isInteger(err?.statusCode) ? err.statusCode : 500;
      console.error(`[PTQVI API ERROR ${status}] ${req.method} ${req.url || "/"}:`, err.message);

      if (!res.headersSent) {
        sendJson(res, status, { ok: false, error: err.message });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  // Permite subidas multimedia grandes sin cortar el stream, manteniendo límite en cabeceras
  server.requestTimeout = 0;
  server.headersTimeout = 30000;
  server.keepAliveTimeout = 15000;

  return new Promise((resolve, reject) => {
    let started = false;
    let stopPromise = null;

    server.on("error", (err) => {
      if (!started) {
        reject(err);
        return;
      }
      console.error(`[PTQVI HTTP SERVER ERROR] ${err.message}`);
    });

    server.listen(port, host, () => {
      started = true;
      console.log(`[PTQVI API/UI] Servidor HTTP de La Tulpa activo en http://${host}:${port}`);
      resolve({
        server,
        stop() {
          if (stopPromise) return stopPromise;

          stopPromise = new Promise((res) => {
            const fallbackTimer = setTimeout(() => {
              console.warn("[PTQVI API/UI] Cierre HTTP forzado tras tiempo de espera.");
              res();
            }, 2000);
            fallbackTimer.unref();

            server.closeIdleConnections?.();
            server.close(() => {
              clearTimeout(fallbackTimer);
              console.log("[PTQVI API/UI] Servidor HTTP detenido.");
              res();
            });
            server.closeAllConnections?.();
          });

          return stopPromise;
        }
      });
    });
  });
}
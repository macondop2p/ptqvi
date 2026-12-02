/* ========================================================================
   PTQVI NODE — SERVIDOR DE ARCHIVOS ESTÁTICOS DE LA TULPA (./ui/)
   ubicacion: src/api/static-ui.js
   ======================================================================== */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { sendJson } from "./http-utils.js";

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
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff2": "font/woff2",
  ".mp4": "video/mp4",
  ".webm": "video/webm"
};

const HTML_CSP_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "connect-src 'self' http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:* https: wss:",
  "img-src 'self' data: blob:",
  "media-src 'self' blob: data:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'"
].join("; ");

export function createStaticUiHandler({ resolvedUiDir, nodeName = "PTQVI-NODE" }) {
  return async function serveStaticUi(req, res, pathname) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, {
        "Content-Type": "text/plain; charset=utf-8",
        "Allow": "GET, HEAD"
      });
      res.end("Método no permitido para recursos estáticos.");
      return;
    }

    let realUiRoot;
    try {
      realUiRoot = await fsp.realpath(resolvedUiDir);
    } catch {
      sendJson(res, 200, {
        node: nodeName,
        message: "API PTQVI activa. Coloca los archivos de interfaz gráfica en ./ui/ para abrir La Tulpa."
      });
      return;
    }

    let decodedPathname;
    try {
      decodedPathname = decodeURIComponent(pathname || "/");
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Ruta URL malformada.");
      return;
    }

    if (decodedPathname.includes("\0")) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Ruta inválida.");
      return;
    }

    const relativePath = decodedPathname === "/" ? "index.html" : decodedPathname.replace(/^\/+/, "");
    const resolvedPath = path.resolve(realUiRoot, relativePath);

    if (resolvedPath !== realUiRoot && !resolvedPath.startsWith(realUiRoot + path.sep)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Acceso denegado.");
      return;
    }

    let targetFile = resolvedPath;
    let stat = await fsp.stat(targetFile).catch(() => null);

    if (!stat || stat.isDirectory()) {
      // Si solicita un activo con extensión (.js, .css, .json, etc.) inexistente, devolver 404 real
      if (path.extname(relativePath)) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(`Recurso estático no encontrado: ${relativePath}`);
        return;
      }
      targetFile = path.join(realUiRoot, "index.html");
      stat = await fsp.stat(targetFile).catch(() => null);
    }

    if (!stat || !stat.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Archivo index.html no encontrado en ./ui/.");
      return;
    }

    // Verificar también destino real tras resolver symlinks
    const realTargetFile = await fsp.realpath(targetFile).catch(() => null);
    if (
      !realTargetFile ||
      (realTargetFile !== realUiRoot && !realTargetFile.startsWith(realUiRoot + path.sep))
    ) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Acceso denegado.");
      return;
    }

    const ext = path.extname(realTargetFile).toLowerCase();
    const contentType = MIME_TYPES[ext] || "application/octet-stream";

    const responseHeaders = {
      "Content-Type": contentType,
      "Content-Length": stat.size,
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer"
    };

    if (ext === ".html") {
      responseHeaders["Content-Security-Policy"] = HTML_CSP_POLICY;
      responseHeaders["X-Frame-Options"] = "DENY";
    }

    res.writeHead(200, responseHeaders);

    if (req.method === "HEAD") {
      res.end();
      return;
    }

    const stream = fs.createReadStream(realTargetFile);
    res.on("close", () => {
      if (!stream.destroyed) stream.destroy();
    });
    stream.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      }
      if (!res.writableEnded) res.end();
    });
    stream.pipe(res);
  };
}
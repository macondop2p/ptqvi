/* ========================================================================
   PTQVI NODE — UTILIDADES HTTP, CORS Y AUTENTICACIÓN ADMINISTRATIVA
   ubicacion: src/api/http-utils.js
   ======================================================================== */

import crypto from "node:crypto";

export class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

export function sendJson(res, statusCode, payload) {
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(body);
}

export function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let total = 0;
    let settled = false;
    const chunks = [];

    const fail = (err) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      reject(err);
    };

    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        fail(new HttpError(413, "El cuerpo JSON excede el tamaño máximo permitido."));
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      if (chunks.length === 0) {
        settled = true;
        resolve({});
        return;
      }

      try {
        const rawText = Buffer.concat(chunks).toString("utf-8").trim();
        chunks.length = 0;
        if (!rawText) {
          settled = true;
          resolve({});
          return;
        }

        const parsed = JSON.parse(rawText);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          fail(new HttpError(400, "El cuerpo JSON debe ser un objeto clave-valor."));
          return;
        }

        settled = true;
        resolve(parsed);
      } catch {
        fail(new HttpError(400, "JSON inválido en el cuerpo de la petición."));
      }
    });

    req.on("error", (err) => fail(err));
  });
}

export function isLoopbackAddress(remoteAddress = "") {
  const addr = String(remoteAddress).trim();
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

export function timingSafeTokenMatch(provided, expected) {
  const rawProvided = String(provided || "");
  const rawExpected = String(expected || "");
  if (!rawProvided || !rawExpected) return false;

  const digestA = crypto.createHash("sha256").update(rawProvided, "utf-8").digest();
  const digestB = crypto.createHash("sha256").update(rawExpected, "utf-8").digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

export function createSecurityHelpers({ adminToken = "", allowedOrigins = [] } = {}) {
  const normalizedOrigins = new Set(
    (Array.isArray(allowedOrigins) ? allowedOrigins : [])
      .map((o) => String(o || "").trim().replace(/\/+$/, "").toLowerCase())
      .filter(Boolean)
  );

  function applyCorsHeaders(req, res) {
    const origin = req.headers.origin;
    if (origin) {
      const cleanOrigin = String(origin).trim().replace(/\/+$/, "").toLowerCase();
      const isLocalOrigin = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(cleanOrigin);
      if (isLocalOrigin || normalizedOrigins.has(cleanOrigin)) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
      }
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, POST, DELETE, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, X-PTQVI-Token, X-Admin-Secret, X-Requested-With"
    );
  }

  function hasValidAdminToken(req) {
    if (!adminToken) return false;
    const authHeader = String(req.headers.authorization || "");
    const bearerToken = /^Bearer\s+/i.test(authHeader)
      ? authHeader.replace(/^Bearer\s+/i, "").trim()
      : "";
    const headerToken =
      req.headers["x-ptqvi-token"] ||
      req.headers["x-admin-secret"] ||
      bearerToken;
    return timingSafeTokenMatch(headerToken, adminToken);
  }

  function isAuthorizedAdminMutation(req) {
    if (adminToken) {
      return hasValidAdminToken(req);
    }
    return isLoopbackAddress(req.socket?.remoteAddress);
  }

  return {
    applyCorsHeaders,
    hasValidAdminToken,
    isAuthorizedAdminMutation
  };
}
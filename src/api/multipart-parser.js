/* ========================================================================
   PTQVI NODE — PARSER STREAMING MULTIPART/FORM-DATA (O(1) RAM)
   ubicacion: src/api/multipart-parser.js
   ======================================================================== */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { HttpError } from "./http-utils.js";

export function sanitizeUploadFilename(rawName) {
  const base = path.basename(String(rawName || "").trim());
  const cleaned = base.replace(/[^\w.\-() ]+/g, "_").trim();
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : `rollo_${Date.now()}.bin`;
}

/**
 * Parsea peticiones multipart/form-data escribiendo archivos en disco por streaming
 * con control real de backpressure y limpieza automática si falla o se aborta.
 */
export function parseMultipartUpload(req, targetDir, maxBytes = 2 * 1024 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const contentType = String(req.headers["content-type"] || "");
    const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
    const rawBoundary = (boundaryMatch?.[1] || boundaryMatch?.[2] || "").trim();

    if (!rawBoundary || rawBoundary.length > 80) {
      return reject(new HttpError(400, "Encabezado Content-Type multipart/form-data inválido."));
    }

    const boundaryStr = `--${rawBoundary}`;
    const boundaryBuf = Buffer.from(boundaryStr);
    const nextBoundaryBuf = Buffer.from(`\r\n${boundaryStr}`);
    const headerSepBuf = Buffer.from("\r\n\r\n");

    const fields = {};
    const createdPaths = new Set();
    let savedFile = null;
    let activeFileStream = null;
    let activeFieldName = "";
    let activeFieldChunks = [];
    let activeFieldBytes = 0;
    let state = "PREAMBLE";
    let carry = Buffer.alloc(0);
    let totalBytes = 0;
    let settled = false;

    const unlinkAfterStreamClose = (stream, filePath) => {
      if (!filePath) return;
      if (stream && !stream.closed) {
        stream.once("close", () => {
          fsp.unlink(filePath).catch(() => {});
        });
        try {
          stream.destroy();
        } catch {}
      } else {
        fsp.unlink(filePath).catch(() => {});
      }
    };

    const cleanupPartialFiles = () => {
      const currentStream = activeFileStream;
      activeFileStream = null;

      if (currentStream && savedFile?.savedPath) {
        unlinkAfterStreamClose(currentStream, savedFile.savedPath);
      } else if (currentStream) {
        try {
          currentStream.destroy();
        } catch {}
      }

      for (const filePath of createdPaths) {
        if (currentStream && filePath === savedFile?.savedPath) continue;
        fsp.unlink(filePath).catch(() => {});
      }
      createdPaths.clear();
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      carry = Buffer.alloc(0);
      activeFieldChunks = [];
      cleanupPartialFiles();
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
            if (savedFile) {
              throw new HttpError(400, "Solo se permite subir un archivo por petición.");
            }

            let safeFilename = sanitizeUploadFilename(filenameMatch[1]);
            fs.mkdirSync(targetDir, { recursive: true });
            let destPath = path.join(targetDir, safeFilename);
            if (fs.existsSync(destPath)) {
              const ext = path.extname(safeFilename);
              const stem = path.basename(safeFilename, ext);
              const randSuffix = crypto.randomBytes(3).toString("hex");
              safeFilename = `${stem}_${Date.now()}_${randSuffix}${ext}`;
              destPath = path.join(targetDir, safeFilename);
            }

            createdPaths.add(destPath);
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

      if (state === "DONE" && carry.length > 0) {
        carry = Buffer.alloc(0);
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

      if (state === "DONE") return;

      processingChain = processingChain
        .then(async () => {
          if (settled || state === "DONE") return;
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
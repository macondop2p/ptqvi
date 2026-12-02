/* ========================================================================
   PTQVI NODE — CONSTRUCTOR NATIVO BEP-3 (.TORRENT BENCODE BUFFER)
   ubicacion: src/p2p/torrent-builder.js
   ======================================================================== */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const MIN_PIECE_LENGTH = 16384; // 16 KB (unidad base Wire PTQVI)

export function selectPieceLength(fileSize) {
  if (fileSize < 64 * 1024 * 1024) return 65536;          // 64 KB
  if (fileSize < 512 * 1024 * 1024) return 262144;        // 256 KB
  if (fileSize < 2 * 1024 * 1024 * 1024) return 524288;   // 512 KB
  return 1048576;                                         // 1 MB (>= 2 GB)
}

function encodeBencodeString(value) {
  const buf = Buffer.isBuffer(value) ? value : Buffer.from(String(value), "utf8");
  return Buffer.concat([Buffer.from(`${buf.length}:`, "ascii"), buf]);
}

function encodeBencodeInt(num) {
  const safeInt = Math.trunc(Number(num));
  if (!Number.isSafeInteger(safeInt)) {
    throw new Error(`Entero bencode inválido o fuera de rango seguro: ${num}`);
  }
  return Buffer.from(`i${safeInt}e`, "ascii");
}

function encodeBencodeList(items) {
  return Buffer.concat([Buffer.from("l", "ascii"), ...items, Buffer.from("e", "ascii")]);
}

function compareCodePoints(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

async function collectDirectoryFiles(rootDir, currentDir = rootDir) {
  const entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
  entries.sort((a, b) => compareCodePoints(a.name, b.name));

  const results = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue; // Ignorar archivos ocultos (.DS_Store, etc.)
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      const nested = await collectDirectoryFiles(rootDir, fullPath);
      results.push(...nested);
    } else if (entry.isFile()) {
      const stat = await fs.promises.stat(fullPath);
      if (stat.size > 0) {
        const relParts = path.relative(rootDir, fullPath).split(path.sep);
        results.push({ fullPath, relParts, size: stat.size });
      }
    }
  }
  return results;
}

async function computePiecesBuffer(fileDescriptors, pieceLength, totalBytes) {
  const totalPieces = Math.ceil(totalBytes / pieceLength);
  const piecesRaw = Buffer.alloc(totalPieces * 20);

  let pendingChunks = [];
  let pendingBytes = 0;
  let pieceIndex = 0;
  let bytesHashed = 0;

  const flushPiece = (pieceBuf) => {
    if (pieceIndex >= totalPieces) {
      throw new Error("El tamaño real del archivo excede el tamaño esperado durante el cálculo SHA-1.");
    }
    const digest = crypto.createHash("sha1").update(pieceBuf).digest();
    digest.copy(piecesRaw, pieceIndex * 20);
    pieceIndex++;
    bytesHashed += pieceBuf.length;
  };

  for (const file of fileDescriptors) {
    await new Promise((resolve, reject) => {
      const stream = fs.createReadStream(file.fullPath, { highWaterMark: pieceLength });

      stream.on("data", (chunk) => {
        pendingChunks.push(chunk);
        pendingBytes += chunk.length;

        if (pendingBytes >= pieceLength) {
          const merged =
            pendingChunks.length === 1 ? pendingChunks[0] : Buffer.concat(pendingChunks);
          let offset = 0;

          while (merged.length - offset >= pieceLength) {
            flushPiece(merged.subarray(offset, offset + pieceLength));
            offset += pieceLength;
          }

          const remainder = merged.subarray(offset);
          pendingChunks = remainder.length > 0 ? [remainder] : [];
          pendingBytes = remainder.length;
        }
      });

      stream.on("end", resolve);
      stream.on("error", reject);
    });
  }

  if (pendingBytes > 0) {
    const lastBuf = pendingChunks.length === 1 ? pendingChunks[0] : Buffer.concat(pendingChunks);
    flushPiece(lastBuf);
  }

  if (bytesHashed !== totalBytes || pieceIndex !== totalPieces) {
    throw new Error(
      `Integridad BEP-3 comprometida: se leyeron ${bytesHashed}/${totalBytes} bytes (${pieceIndex}/${totalPieces} piezas).`
    );
  }

  return piecesRaw;
}

/**
 * Lee un archivo o carpeta por streaming y genera un Buffer .torrent BEP-3 completo
 * listo para ser consumido por WebTorrent sin dependencias externas.
 *
 * @param {string} targetPath - Ruta al archivo o directorio
 * @param {string[]} [announceTrackers=[]] - Lista de trackers WebSocket/HTTP/UDP
 * @param {Object} [options={}]
 * @param {number} [options.pieceLength] - Tamaño de pieza forzado (múltiplo de 16 KB)
 */
export async function buildTorrentBufferFromFile(
  targetPath,
  announceTrackers = [],
  options = {}
) {
  const stat = await fs.promises.stat(targetPath);
  const baseName = path.basename(targetPath);
  const isDir = stat.isDirectory();

  if (!stat.isFile() && !isDir) {
    throw new Error(`La ruta a indexar no es un archivo ni directorio válido: ${targetPath}`);
  }

  let fileDescriptors = [];
  let totalSize = 0;

  if (isDir) {
    fileDescriptors = await collectDirectoryFiles(targetPath);
    totalSize = fileDescriptors.reduce((acc, f) => acc + f.size, 0);
  } else {
    totalSize = stat.size;
    fileDescriptors = [{ fullPath: targetPath, relParts: [baseName], size: totalSize }];
  }

  if (totalSize <= 0 || fileDescriptors.length === 0) {
    throw new Error(`El recurso a indexar está vacío: ${targetPath}`);
  }

  let pieceLength = selectPieceLength(totalSize);
  if (options.pieceLength !== undefined) {
    const forced = Math.trunc(Number(options.pieceLength));
    if (!Number.isSafeInteger(forced) || forced < MIN_PIECE_LENGTH || forced % MIN_PIECE_LENGTH !== 0) {
      throw new Error(`pieceLength inválido (debe ser múltiplo de ${MIN_PIECE_LENGTH} bytes): ${options.pieceLength}`);
    }
    pieceLength = forced;
  }

  const piecesRaw = await computePiecesBuffer(fileDescriptors, pieceLength, totalSize);

  // Diccionario 'info' (claves en orden lexicográfico estricto BEP-3)
  let infoBuffer;
  if (isDir) {
    const encodedFiles = fileDescriptors.map((f) => {
      const pathList = encodeBencodeList(f.relParts.map((part) => encodeBencodeString(part)));
      return Buffer.concat([
        Buffer.from("d", "ascii"),
        encodeBencodeString("length"),
        encodeBencodeInt(f.size),
        encodeBencodeString("path"),
        pathList,
        Buffer.from("e", "ascii")
      ]);
    });

    infoBuffer = Buffer.concat([
      Buffer.from("d", "ascii"),
      encodeBencodeString("files"),
      encodeBencodeList(encodedFiles),
      encodeBencodeString("name"),
      encodeBencodeString(baseName),
      encodeBencodeString("piece length"),
      encodeBencodeInt(pieceLength),
      encodeBencodeString("pieces"),
      encodeBencodeString(piecesRaw),
      Buffer.from("e", "ascii")
    ]);
  } else {
    infoBuffer = Buffer.concat([
      Buffer.from("d", "ascii"),
      encodeBencodeString("length"),
      encodeBencodeInt(totalSize),
      encodeBencodeString("name"),
      encodeBencodeString(baseName),
      encodeBencodeString("piece length"),
      encodeBencodeInt(pieceLength),
      encodeBencodeString("pieces"),
      encodeBencodeString(piecesRaw),
      Buffer.from("e", "ascii")
    ]);
  }

  const infoHash = crypto.createHash("sha1").update(infoBuffer).digest("hex");

  // Diccionario raíz .torrent (claves en orden lexicográfico estricto BEP-3)
  const trackers = Array.isArray(announceTrackers)
    ? Array.from(new Set(announceTrackers.map((t) => String(t || "").trim()).filter(Boolean)))
    : [];
  const rootParts = [Buffer.from("d", "ascii")];

  if (trackers.length > 0) {
    rootParts.push(encodeBencodeString("announce"), encodeBencodeString(trackers[0]));
    const tiers = trackers.map((tr) => encodeBencodeList([encodeBencodeString(tr)]));
    rootParts.push(encodeBencodeString("announce-list"), encodeBencodeList(tiers));
  }

  rootParts.push(
    encodeBencodeString("created by"),
    encodeBencodeString("PTQVI-Node/1.0"),
    encodeBencodeString("creation date"),
    encodeBencodeInt(Math.floor(Date.now() / 1000)),
    encodeBencodeString("info"),
    infoBuffer,
    Buffer.from("e", "ascii")
  );

  return {
    torrentBuffer: Buffer.concat(rootParts),
    infoHash,
    fileName: baseName,
    fileSize: totalSize,
    pieceLength
  };
}
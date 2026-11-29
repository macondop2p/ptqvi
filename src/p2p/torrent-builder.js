/* ========================================================================
   PTQVI NODE — CONSTRUCTOR NATIVO BEP-3 (.TORRENT BENCODE BUFFER)
   ubicacion: src/p2p/torrent-builder.js
   ======================================================================== */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export function selectPieceLength(fileSize) {
  if (fileSize < 64 * 1024 * 1024) return 65536;       // 64 KB
  if (fileSize < 512 * 1024 * 1024) return 262144;     // 256 KB
  return 524288;                                       // 512 KB
}

function encodeBencodeString(value) {
  const buf = Buffer.isBuffer(value) ? value : Buffer.from(String(value), "utf8");
  return Buffer.concat([Buffer.from(`${buf.length}:`, "ascii"), buf]);
}

function encodeBencodeInt(num) {
  return Buffer.from(`i${Math.trunc(num)}e`, "ascii");
}

function encodeBencodeList(items) {
  return Buffer.concat([Buffer.from("l", "ascii"), ...items, Buffer.from("e", "ascii")]);
}

/**
 * Lee un archivo por streaming y genera un Buffer .torrent BEP-3 completo
 * listo para ser consumido por WebTorrent v2 sin dependencias externas.
 */
export async function buildTorrentBufferFromFile(filePath, announceTrackers = []) {
  const stat = await fs.promises.stat(filePath);
  if (!stat.isFile() || stat.size <= 0) {
    throw new Error(`El archivo a indexar no es válido o está vacío: ${filePath}`);
  }

  const fileSize = stat.size;
  const fileName = path.basename(filePath);
  const pieceLength = selectPieceLength(fileSize);
  const totalPieces = Math.ceil(fileSize / pieceLength);
  const piecesRaw = Buffer.allocUnsafe(totalPieces * 20);

  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath, { highWaterMark: pieceLength });
    let pendingChunks = [];
    let pendingBytes = 0;
    let pieceIndex = 0;

    const flushPiece = (pieceBuf) => {
      const digest = crypto.createHash("sha1").update(pieceBuf).digest();
      digest.copy(piecesRaw, pieceIndex * 20);
      pieceIndex++;
    };

    stream.on("data", (chunk) => {
      pendingChunks.push(chunk);
      pendingBytes += chunk.length;

      if (pendingBytes >= pieceLength) {
        const merged = pendingChunks.length === 1 ? pendingChunks[0] : Buffer.concat(pendingChunks);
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

    stream.on("end", () => {
      if (pendingBytes > 0) {
        const lastBuf = pendingChunks.length === 1 ? pendingChunks[0] : Buffer.concat(pendingChunks);
        flushPiece(lastBuf);
      }
      resolve();
    });

    stream.on("error", reject);
  });

  // Diccionario 'info' (claves en orden lexicográfico estricto BEP-3)
  const infoBuffer = Buffer.concat([
    Buffer.from("d", "ascii"),
    encodeBencodeString("length"),
    encodeBencodeInt(fileSize),
    encodeBencodeString("name"),
    encodeBencodeString(fileName),
    encodeBencodeString("piece length"),
    encodeBencodeInt(pieceLength),
    encodeBencodeString("pieces"),
    encodeBencodeString(piecesRaw),
    Buffer.from("e", "ascii")
  ]);

  const infoHash = crypto.createHash("sha1").update(infoBuffer).digest("hex");

  // Diccionario raíz .torrent (claves en orden lexicográfico estricto BEP-3)
  const trackers = Array.isArray(announceTrackers) ? announceTrackers.filter(Boolean) : [];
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
    fileName,
    fileSize,
    pieceLength
  };
}
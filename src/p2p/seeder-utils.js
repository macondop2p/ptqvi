/* ========================================================================
   PTQVI NODE — UTILIDADES PURAS DE MAGNET, BTIH Y RUTAS DE DISCO
   ubicacion: src/p2p/seeder-utils.js
   ======================================================================== */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { buildNanflixMagnetURI, isStrictNanoAddress } from "../nano/wallet.js";

export const VALID_MAGNET_BTIH_REGEX = /^magnet:\?.*xt=urn:btih:([a-f0-9]{40}|[a-z2-7]{32})(?:&|$)/i;
export const VIDEO_EXT_REGEX = /\.(mp4|webm|mkv|m4v|ogg|mov)$/i;
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

export function base32ToHex40(base32Str) {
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

export function extractBtihFromMagnet(magnetURI) {
  const match = String(magnetURI || "")
    .trim()
    .match(VALID_MAGNET_BTIH_REGEX);
  if (!match) return "";

  const rawBtih = match[1].toLowerCase();
  return rawBtih.length === 32 ? base32ToHex40(rawBtih) : rawBtih;
}

export function extractCreatorWalletFromMagnet(magnetURI) {
  const match = String(magnetURI || "").match(
    /(?:[?&])(?:creator_wallet|creator)=((?:nano|xrb)_[13][13456789abcdefghijkmnopqrstuwxyz]{59})(?:&|$)/i
  );
  if (!match) return "";
  const normalized = match[1].toLowerCase().replace(/^xrb_/, "nano_");
  return isStrictNanoAddress(normalized) ? normalized : "";
}

export function buildCanonicalMagnet(btih, { name = "", creatorWallet = "", trackers = [] } = {}) {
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

export function sanitizeFilename(rawName, fallback = "rollo.bin") {
  const base = path.basename(String(rawName || "").trim());
  const cleaned = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim();
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : fallback;
}

export function normalizeCreatorWallet(rawWallet) {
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

export function isSubPath(parentDir, candidatePath) {
  const resolvedParent = path.resolve(parentDir);
  const resolvedCandidate = path.resolve(candidatePath);
  return (
    resolvedCandidate !== resolvedParent &&
    resolvedCandidate.startsWith(resolvedParent + path.sep)
  );
}

export function resolveUniqueTargetPath(targetDir, safeBaseName, sourcePath) {
  const candidate = path.join(targetDir, safeBaseName);
  if (!fs.existsSync(candidate) || path.resolve(sourcePath) === candidate) {
    return candidate;
  }

  const ext = path.extname(safeBaseName);
  const stem = path.basename(safeBaseName, ext);
  const suffix = crypto.randomBytes(2).toString("hex");
  return path.join(targetDir, `${stem}_${suffix}${ext}`);
}
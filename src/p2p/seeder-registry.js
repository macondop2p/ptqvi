/* ========================================================================
   PTQVI NODE — PERSISTENCIA EN DISCO DE BOBINAS (seeding-registry.json)
   ubicacion: src/p2p/seeder-registry.js
   ======================================================================== */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const VALID_INFOHASH_REGEX = /^[a-f0-9]{40}$/i;
const NANO_WALLET_REGEX = /^(?:nano|xrb)_[13][13456789abcdefghijkmnopqrstuwxyz]{59}$/i;

export function normalizeInfoHash(value) {
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    return value.length === 20 ? Buffer.from(value).toString("hex").toLowerCase() : "";
  }
  const clean = String(value || "")
    .trim()
    .toLowerCase();
  return VALID_INFOHASH_REGEX.test(clean) ? clean : "";
}

function normalizePathForCompare(targetPath) {
  const resolved = path.resolve(String(targetPath));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function sanitizeEntry(key, item) {
  const hash = normalizeInfoHash(item?.infoHash || key);
  if (!hash || !item || typeof item !== "object" || Array.isArray(item)) return null;

  const rawWallet = String(item.creatorWallet || "")
    .trim()
    .toLowerCase()
    .replace(/^xrb_/, "nano_");
  const cleanWallet = NANO_WALLET_REGEX.test(rawWallet) ? rawWallet : "";

  return {
    infoHash: hash,
    name: String(item.name || `Rollo_${hash.slice(0, 8)}`).trim(),
    filePath: item.filePath ? path.resolve(String(item.filePath)) : "",
    magnetURI: String(item.magnetURI || "").trim(),
    creatorWallet: cleanWallet,
    role: String(item.role || "REEL").trim().toUpperCase() || "REEL",
    sizeBytes: Math.max(0, Math.floor(Number(item.sizeBytes) || 0)),
    pieceLength: Math.max(0, Math.floor(Number(item.pieceLength) || 0)),
    completed: item.completed !== false,
    addedAt: typeof item.addedAt === "string" ? item.addedAt : new Date().toISOString(),
    updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : new Date().toISOString()
  };
}

export function createSeederRegistry(dataDir) {
  const registryPath = path.resolve(dataDir, "seeding-registry.json");
  let entries = Object.create(null);

  function load() {
    try {
      if (!fs.existsSync(registryPath)) return;
      const rawText = fs.readFileSync(registryPath, "utf-8").replace(/^\uFEFF/, "");
      const parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;

      const cleanMap = Object.create(null);
      for (const [key, item] of Object.entries(parsed)) {
        if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
        const sanitized = sanitizeEntry(key, item);
        if (sanitized) {
          cleanMap[sanitized.infoHash] = sanitized;
        }
      }
      entries = cleanMap;
    } catch (err) {
      console.warn(`[PTQVI REGISTRY] No se pudo leer seeding-registry.json: ${err.message}`);
      try {
        const backupPath = `${registryPath}.corrupt.${Date.now()}`;
        fs.copyFileSync(registryPath, backupPath);
        console.warn(`[PTQVI REGISTRY] Respaldo corrupto guardado en: ${backupPath}`);
      } catch {
        // Ignorar fallo de respaldo si no hay permisos de escritura
      }
    }
  }

  function save() {
    fs.mkdirSync(path.dirname(registryPath), { recursive: true });
    const randHex = crypto.randomBytes(3).toString("hex");
    const tmpPath = `${registryPath}.${process.pid}.${Date.now()}.${randHex}.tmp`;
    const serialized = JSON.stringify(entries, null, 2);

    try {
      fs.writeFileSync(tmpPath, serialized, "utf-8");
      try {
        fs.renameSync(tmpPath, registryPath);
      } catch (renameErr) {
        if (process.platform === "win32" && (renameErr.code === "EPERM" || renameErr.code === "EBUSY")) {
          fs.copyFileSync(tmpPath, registryPath);
        } else {
          throw renameErr;
        }
      }
    } finally {
      if (fs.existsSync(tmpPath)) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // Ignorar error si ya fue renombrado
        }
      }
    }
  }

  function get(infoHash) {
    const hash = normalizeInfoHash(infoHash);
    return hash && entries[hash] ? { ...entries[hash] } : null;
  }

  function findByFilePath(targetPath) {
    if (!targetPath) return null;
    const normalizedTarget = normalizePathForCompare(targetPath);
    const found = Object.values(entries).find(
      (item) => item?.filePath && normalizePathForCompare(item.filePath) === normalizedTarget
    );
    return found ? { ...found } : null;
  }

  function upsert(record) {
    const hash = normalizeInfoHash(record?.infoHash);
    if (!hash) {
      throw new Error("No se puede persistir una bobina sin infoHash válido.");
    }
    const previous = entries[hash];
    const sanitized = sanitizeEntry(hash, {
      ...previous,
      ...record,
      infoHash: hash,
      addedAt: previous?.addedAt || record.addedAt || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });

    entries[hash] = sanitized;
    save();
    return { ...entries[hash] };
  }

  function remove(infoHash) {
    const hash = normalizeInfoHash(infoHash);
    if (!hash || !entries[hash]) return null;
    const deleted = { ...entries[hash] };
    delete entries[hash];
    save();
    return deleted;
  }

  function listAll() {
    return Object.values(entries).map((item) => ({ ...item }));
  }

  load();

  return {
    registryPath,
    get,
    findByFilePath,
    upsert,
    remove,
    listAll
  };
}
/* ========================================================================
   PTQVI NODE — PERSISTENCIA EN DISCO DE BOBINAS (seeding-registry.json)
   ubicacion: src/p2p/seeder-registry.js
   ======================================================================== */

import fs from "node:fs";
import path from "node:path";

const VALID_INFOHASH_REGEX = /^[a-f0-9]{40}$/i;

export function normalizeInfoHash(value) {
  const clean = String(value || "")
    .trim()
    .toLowerCase();
  return VALID_INFOHASH_REGEX.test(clean) ? clean : "";
}

export function createSeederRegistry(dataDir) {
  const registryPath = path.resolve(dataDir, "seeding-registry.json");
  let entries = {};

  function load() {
    try {
      if (!fs.existsSync(registryPath)) return;
      const rawText = fs.readFileSync(registryPath, "utf-8").replace(/^\uFEFF/, "");
      const parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== "object") return;

      const cleanMap = {};
      for (const [key, item] of Object.entries(parsed)) {
        const hash = normalizeInfoHash(item?.infoHash || key);
        if (hash && item && typeof item === "object") {
          cleanMap[hash] = { ...item, infoHash: hash };
        }
      }
      entries = cleanMap;
    } catch (err) {
      console.warn(`[PTQVI REGISTRY] No se pudo leer seeding-registry.json: ${err.message}`);
    }
  }

  function save() {
    fs.mkdirSync(path.dirname(registryPath), { recursive: true });
    const tmpPath = `${registryPath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(entries, null, 2), "utf-8");
    fs.renameSync(tmpPath, registryPath);
  }

  function get(infoHash) {
    const hash = normalizeInfoHash(infoHash);
    return hash ? entries[hash] || null : null;
  }

  function findByFilePath(targetPath) {
    const resolved = path.resolve(targetPath);
    return (
      Object.values(entries).find(
        (item) => item?.filePath && path.resolve(item.filePath) === resolved
      ) || null
    );
  }

  function upsert(record) {
    const hash = normalizeInfoHash(record?.infoHash);
    if (!hash) {
      throw new Error("No se puede persistir una bobina sin infoHash válido.");
    }
    entries[hash] = {
      ...record,
      infoHash: hash,
      addedAt: entries[hash]?.addedAt || record.addedAt || new Date().toISOString()
    };
    save();
    return entries[hash];
  }

  function remove(infoHash) {
    const hash = normalizeInfoHash(infoHash);
    if (!hash || !entries[hash]) return null;
    const deleted = entries[hash];
    delete entries[hash];
    save();
    return deleted;
  }

  function listAll() {
    return Object.values(entries);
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
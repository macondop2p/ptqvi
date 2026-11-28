/* ========================================================================
   PTQVI NODE — MOTOR WEBTORRENT PERSISTENTE EN DISCO + BEP-10
   ubicacion: src/p2p/seeder-engine.js
   ======================================================================== */

import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import WebTorrent from "webtorrent";
import { WIRE_CHUNK_BYTES } from "./wire-handshake.js";
import { buildNanflixMagnetURI, isStrictNanoAddress } from "../nano/wallet.js";

const VALID_MAGNET_BTIH_REGEX = /^magnet:\?.*xt=urn:btih:([a-f0-9]{40}|[a-z2-7]{32})(?:&|$)/i;
const VALID_INFOHASH_REGEX = /^[a-f0-9]{40}$/i;

function normalizeHash(value) {
  const clean = String(value || "").trim().toLowerCase();
  return VALID_INFOHASH_REGEX.test(clean) ? clean : "";
}

function extractBtihFromMagnet(magnetURI) {
  const match = String(magnetURI || "").trim().match(VALID_MAGNET_BTIH_REGEX);
  return match ? match[1].toLowerCase() : "";
}

/**
 * Crea el motor P2P persistente en disco para el nodo dedicado PTQVI.
 *
 * @param {Object} options
 * @param {string} options.torrentsDir - Ruta absoluta donde se almacenan los archivos sembrados
 * @param {string} options.dataDir - Ruta absoluta para persistir el registro de bobinas
 * @param {Object} options.wireManager - Instancia de createPtqviWireManager()
 * @param {Object} [options.paymentEngine] - Instancia de createPtqviPaymentEngine()
 * @param {Object} [options.config] - Configuración global de config/default.json
 */
export function createPtqviSeederEngine({
  torrentsDir,
  dataDir,
  wireManager,
  paymentEngine = null,
  config = {}
} = {}) {
  const events = new EventEmitter();
  const registryPath = path.resolve(dataDir, "seeding-registry.json");

  const localTrackerUrl = `ws://127.0.0.1:${config?.network?.trackerWsPort || 8000}`;
  const bootstrapTrackers = Array.isArray(config?.p2p?.bootstrapTrackers)
    ? config.p2p.bootstrapTrackers
    : [
        "wss://tracker.openwebtorrent.com",
        "wss://tracker.btorrent.xyz",
        "wss://tracker.webtorrent.dev"
      ];

  const announceTrackers = Array.from(new Set([localTrackerUrl, ...bootstrapTrackers]));
  const client = new WebTorrent();

  // Mapas de promesas en vuelo para evitar colisiones simultáneas sobre el mismo archivo o BTIH
  const inFlightSeeds = new Map();
  const inFlightMagnets = new Map();

  client.on("error", (err) => {
    console.error(`[PTQVI SEEDER ERROR] ${err?.message || err}`);
    events.emit("error", err);
  });

  // Registro persistente: Map<infoHash, StoredReelEntry>
  let persistedReels = {};

  function loadRegistry() {
    try {
      if (!fs.existsSync(registryPath)) return;
      const raw = JSON.parse(fs.readFileSync(registryPath, "utf-8").replace(/^\uFEFF/, ""));
      if (!raw || typeof raw !== "object") return;

      const sanitized = {};
      for (const [key, entry] of Object.entries(raw)) {
        const hash = normalizeHash(entry?.infoHash || key);
        if (hash && entry && typeof entry === "object") {
          sanitized[hash] = { ...entry, infoHash: hash };
        }
      }
      persistedReels = sanitized;
    } catch (err) {
      console.warn(`[PTQVI SEEDER] Error leyendo registro persistente: ${err.message}`);
    }
  }

  function saveRegistry() {
    fs.mkdirSync(path.dirname(registryPath), { recursive: true });
    fs.writeFileSync(registryPath, JSON.stringify(persistedReels, null, 2), "utf-8");
  }

  loadRegistry();

  /**
   * Vincula extensión BEP-10 (nanflix_xno_wire) y contabilidad de 16 KB a cada peer.
   */
  function attachWireTracking(torrent) {
    if (!torrent || torrent._ptqviTracked) return;
    torrent._ptqviTracked = true;

    const getHash = () => normalizeHash(torrent.infoHash);

    const bindSingleWire = (wire) => {
      if (!wire || wire._ptqviWireBound) return;
      wire._ptqviWireBound = true;

      if (wireManager?.Extension) {
        try {
          wire.use(wireManager.Extension);
        } catch (err) {
          console.warn(`[PTQVI WIRE] No se pudo inyectar extensión BEP-10: ${err.message}`);
        }
      }

      const resolvePeerId = () => wire.peerId || wire.remoteAddress || "unknown-peer";

      wire.on("upload", (bytes) => {
        const h = getHash();
        if (h && bytes > 0 && wireManager?.recordChunkTransfer) {
          wireManager.recordChunkTransfer(h, resolvePeerId(), "upload", bytes);
        }
      });

      wire.on("download", (bytes) => {
        const h = getHash();
        if (h && bytes > 0 && wireManager?.recordChunkTransfer) {
          wireManager.recordChunkTransfer(h, resolvePeerId(), "download", bytes);
        }
      });

      wire.once("close", () => {
        wire._ptqviWireBound = false;
      });
    };

    if (Array.isArray(torrent.wires)) {
      torrent.wires.forEach(bindSingleWire);
    }
    torrent.on("wire", bindSingleWire);
  }

  /**
   * Siembra un archivo local en disco y genera su enlace magnético NanFlix.
   */
  function seedLocalFile(
    filePath,
    {
      name = "",
      creatorWallet = "",
      role = "REEL",
      copyToStore = true
    } = {}
  ) {
    const rawPath = String(filePath || "").trim();
    if (!rawPath) {
      return Promise.reject(new Error("Ruta de archivo vacía al intentar sembrar."));
    }

    const resolvedSrc = path.resolve(rawPath);
    if (!fs.existsSync(resolvedSrc) || !fs.statSync(resolvedSrc).isFile()) {
      return Promise.reject(new Error(`El archivo a sembrar no existe o no es válido: ${resolvedSrc}`));
    }

    const baseFilename = path.basename(resolvedSrc);
    const targetPath = copyToStore ? path.join(path.resolve(torrentsDir), baseFilename) : resolvedSrc;

    // 1. Reutilizar promesa si este mismo archivo ya está calculando hash en curso
    if (inFlightSeeds.has(targetPath)) {
      return inFlightSeeds.get(targetPath);
    }

    // 2. Evitar duplicados si el archivo ya está sembrándose en el cliente activo
    const existingEntry = Object.values(persistedReels).find(
      (entry) => entry?.filePath && path.resolve(entry.filePath) === targetPath
    );
    if (existingEntry) {
      const activeTorrent = client.get(existingEntry.infoHash);
      if (activeTorrent) {
        attachWireTracking(activeTorrent);
        return Promise.resolve({
          ...existingEntry,
          torrent: activeTorrent
        });
      }
    }

    const task = new Promise((resolve, reject) => {
      const cleanCreator = String(creatorWallet || "")
        .trim()
        .toLowerCase()
        .replace(/^xrb_/, "nano_");

      if (cleanCreator && !isStrictNanoAddress(cleanCreator)) {
        return reject(new Error(`creatorWallet inválida: ${creatorWallet}`));
      }

      if (copyToStore) {
        fs.mkdirSync(torrentsDir, { recursive: true });
        if (resolvedSrc !== targetPath) {
          fs.copyFileSync(resolvedSrc, targetPath);
        }
      }

      const displayName = String(name || baseFilename).trim() || baseFilename;

      const torrent = client.seed(
        targetPath,
        {
          name: displayName,
          announce: announceTrackers
        },
        (readyTorrent) => {
          const infoHash = normalizeHash(readyTorrent?.infoHash);
          if (!infoHash) {
            return reject(new Error("WebTorrent no pudo calcular un infoHash válido al sembrar."));
          }

          attachWireTracking(readyTorrent);

          const magnetURI = buildNanflixMagnetURI({
            infoHash,
            name: displayName,
            creatorWallet: cleanCreator,
            trackers: announceTrackers
          });

          if (paymentEngine?.setTorrentEconomicPolicy) {
            paymentEngine.setTorrentEconomicPolicy(infoHash, {
              creatorWallet: cleanCreator,
              isCommunityFree: !cleanCreator
            });
          }

          persistedReels[infoHash] = {
            infoHash,
            name: displayName,
            filePath: targetPath,
            magnetURI,
            creatorWallet: cleanCreator,
            role,
            sizeBytes: readyTorrent.length || 0,
            addedAt: persistedReels[infoHash]?.addedAt || new Date().toISOString()
          };
          saveRegistry();

          console.log(
            `[PTQVI SEEDER] Sembrando "${displayName}" (${infoHash.slice(0, 12)}...) | Peers: ${readyTorrent.numPeers}`
          );
          events.emit("torrent:seeding", persistedReels[infoHash]);

          resolve({
            ...persistedReels[infoHash],
            torrent: readyTorrent
          });
        }
      );

      if (torrent && typeof torrent.once === "function") {
        torrent.once("error", (err) => {
          reject(err instanceof Error ? err : new Error(String(err)));
        });
      }
    }).finally(() => {
      inFlightSeeds.delete(targetPath);
    });

    inFlightSeeds.set(targetPath, task);
    return task;
  }

  /**
   * Descarga y re-siembra un magnetURI remoto en el almacenamiento persistente del nodo.
   */
  function addMagnetToNode(magnetURI, { role = "REEL", creatorWallet = "" } = {}) {
    const cleanMagnet = String(magnetURI || "").trim();
    const btih = extractBtihFromMagnet(cleanMagnet);

    if (!btih) {
      return Promise.reject(
        new Error("Enlace magnético inválido: se requiere 'magnet:?xt=urn:btih:<hash_40_hex>'.")
      );
    }

    if (inFlightMagnets.has(btih)) {
      return inFlightMagnets.get(btih);
    }

    const existing = client.get(btih) || client.get(cleanMagnet);
    if (existing) {
      const existingHash = normalizeHash(existing.infoHash) || btih;
      attachWireTracking(existing);
      return Promise.resolve({
        infoHash: existingHash,
        name: existing.name || persistedReels[existingHash]?.name || "Rollo Activo",
        magnetURI: existing.magnetURI || cleanMagnet,
        torrent: existing
      });
    }

    const task = new Promise((resolve, reject) => {
      fs.mkdirSync(torrentsDir, { recursive: true });

      let settled = false;
      const torrent = client.add(cleanMagnet, {
        path: torrentsDir,
        announce: announceTrackers
      });

      torrent.once("error", (err) => {
        if (settled) return;
        settled = true;
        reject(err instanceof Error ? err : new Error(String(err)));
      });

      torrent.once("ready", () => {
        if (settled) return;
        settled = true;

        const infoHash = normalizeHash(torrent.infoHash) || btih;
        attachWireTracking(torrent);

        const cleanCreator = String(creatorWallet || "")
          .trim()
          .toLowerCase()
          .replace(/^xrb_/, "nano_");

        if (paymentEngine?.setTorrentEconomicPolicy) {
          paymentEngine.setTorrentEconomicPolicy(infoHash, {
            creatorWallet: cleanCreator,
            isCommunityFree: !cleanCreator
          });
        }

        persistedReels[infoHash] = {
          infoHash,
          name: torrent.name || `Rollo_${infoHash.slice(0, 8)}`,
          filePath: path.join(torrentsDir, torrent.name || ""),
          magnetURI: torrent.magnetURI || cleanMagnet,
          creatorWallet: cleanCreator,
          role,
          sizeBytes: torrent.length || 0,
          addedAt: persistedReels[infoHash]?.addedAt || new Date().toISOString()
        };
        saveRegistry();

        console.log(
          `[PTQVI SEEDER] Descargando/Replicando "${torrent.name}" (${infoHash.slice(0, 12)}...)`
        );
        events.emit("torrent:added", persistedReels[infoHash]);

        resolve({
          ...persistedReels[infoHash],
          torrent
        });
      });
    }).finally(() => {
      inFlightMagnets.delete(btih);
    });

    inFlightMagnets.set(btih, task);
    return task;
  }

  /**
   * Retira un torrent del cliente y opcionalmente elimina sus archivos del disco.
   */
  function removeTorrent(infoHashOrMagnet, { deleteFiles = false } = {}) {
    return new Promise((resolve) => {
      const raw = String(infoHashOrMagnet || "").trim();
      const extracted = extractBtihFromMagnet(raw) || normalizeHash(raw);
      const target = (extracted && client.get(extracted)) || (raw && client.get(raw)) || null;
      const normalizedHash = normalizeHash(target?.infoHash) || extracted;

      if (normalizedHash && persistedReels[normalizedHash]) {
        delete persistedReels[normalizedHash];
        saveRegistry();
      }

      if (!target) {
        return resolve(false);
      }

      client.remove(target, { destroyStore: deleteFiles }, (err) => {
        if (err) {
          console.warn(`[PTQVI SEEDER] Aviso retirando torrent: ${err.message}`);
        }
        events.emit("torrent:removed", { infoHash: normalizedHash });
        resolve(true);
      });
    });
  }

  /**
   * Restaura al arrancar todas las bobinas registradas previamente en disco.
   */
  async function restorePersistedTorrents() {
    const entries = Object.values(persistedReels);
    if (entries.length === 0) return 0;

    let restored = 0;
    for (const entry of entries) {
      try {
        if (entry.filePath && fs.existsSync(entry.filePath) && fs.statSync(entry.filePath).isFile()) {
          await seedLocalFile(entry.filePath, {
            name: entry.name,
            creatorWallet: entry.creatorWallet,
            role: entry.role,
            copyToStore: false
          });
          restored++;
        } else if (entry.magnetURI && extractBtihFromMagnet(entry.magnetURI)) {
          await addMagnetToNode(entry.magnetURI, {
            role: entry.role,
            creatorWallet: entry.creatorWallet
          });
          restored++;
        }
      } catch (err) {
        console.warn(`[PTQVI SEEDER] No se pudo restaurar "${entry.name}": ${err.message}`);
      }
    }
    return restored;
  }

  /**
   * Telemetría detallada de enjambres activos para la API HTTP y la interfaz de La Tulpa.
   */
  function getSwarmTelemetry() {
    const torrents = client.torrents
      .filter((t) => Boolean(normalizeHash(t?.infoHash)))
      .map((t) => {
        const hash = normalizeHash(t.infoHash);
        const meta = persistedReels[hash] || {};
        const peersSnapshot = wireManager?.getSwarmSnapshot
          ? wireManager.getSwarmSnapshot(hash)
          : [];

        return {
          infoHash: hash,
          name: t.name || meta.name || hash.slice(0, 12),
          role: meta.role || "REEL",
          magnetURI: meta.magnetURI || t.magnetURI || "",
          creatorWallet: meta.creatorWallet || "",
          progress: Number(((t.progress || 0) * 100).toFixed(1)),
          numPeers: t.numPeers || 0,
          verifiedPeers: peersSnapshot.filter((p) => Boolean(p.wallet || p.pgpFingerprint)).length,
          downloadSpeedKB: Number(((t.downloadSpeed || 0) / 1024).toFixed(1)),
          uploadSpeedKB: Number(((t.uploadSpeed || 0) / 1024).toFixed(1)),
          uploadedChunks16KB: Math.round((t.uploaded || 0) / WIRE_CHUNK_BYTES),
          downloadedChunks16KB: Math.round((t.downloaded || 0) / WIRE_CHUNK_BYTES),
          paused: Boolean(t.paused),
          peers: peersSnapshot
        };
      });

    return {
      running: !client.destroyed,
      activeTorrents: torrents.length,
      totalPeers: torrents.reduce((acc, item) => acc + item.numPeers, 0),
      downloadSpeedKB: Number(((client.downloadSpeed || 0) / 1024).toFixed(1)),
      uploadSpeedKB: Number(((client.uploadSpeed || 0) / 1024).toFixed(1)),
      torrents
    };
  }

  function stop() {
    return new Promise((resolve) => {
      if (client.destroyed) return resolve();
      client.destroy(() => {
        console.log("[PTQVI SEEDER] Motor WebTorrent detenido limpiamente.");
        resolve();
      });
    });
  }

  return {
    client,
    events,
    seedLocalFile,
    addMagnetToNode,
    removeTorrent,
    restorePersistedTorrents,
    getSwarmTelemetry,
    stop
  };
}
/* ========================================================================
   PTQVI NODE — MOTOR WEBTORRENT PERSISTENTE EN DISCO + BEP-10
   ubicacion: src/p2p/seeder-engine.js
   ======================================================================== */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import WebTorrent from "webtorrent";
import { WIRE_CHUNK_BYTES } from "./wire-handshake.js";
import { buildNanflixMagnetURI, isStrictNanoAddress } from "../nano/wallet.js";
import { buildTorrentBufferFromFile } from "./torrent-builder.js";
import { createSeederRegistry, normalizeInfoHash } from "./seeder-registry.js";

const VALID_MAGNET_BTIH_REGEX = /^magnet:\?.*xt=urn:btih:([a-f0-9]{40}|[a-z2-7]{32})(?:&|$)/i;
const VIDEO_EXT_REGEX = /\.(mp4|webm|mkv|m4v|ogg|mov)$/i;

function extractBtihFromMagnet(magnetURI) {
  const match = String(magnetURI || "")
    .trim()
    .match(VALID_MAGNET_BTIH_REGEX);
  return match ? match[1].toLowerCase() : "";
}

function sanitizeFilename(rawName, fallback = "rollo.bin") {
  const base = path.basename(String(rawName || "").trim());
  const cleaned = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim();
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : fallback;
}

function normalizeCreatorWallet(rawWallet) {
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

function isSubPath(parentDir, candidatePath) {
  const resolvedParent = path.resolve(parentDir);
  const resolvedCandidate = path.resolve(candidatePath);
  return (
    resolvedCandidate !== resolvedParent &&
    resolvedCandidate.startsWith(resolvedParent + path.sep)
  );
}

function resolveUniqueTargetPath(targetDir, safeBaseName, sourcePath) {
  let candidate = path.join(targetDir, safeBaseName);
  if (!fs.existsSync(candidate) || path.resolve(sourcePath) === candidate) {
    return candidate;
  }

  const ext = path.extname(safeBaseName);
  const stem = path.basename(safeBaseName, ext);
  const suffix = crypto.randomBytes(2).toString("hex");
  return path.join(targetDir, `${stem}_${suffix}${ext}`);
}

/**
 * Crea el motor P2P persistente en disco para el nodo dedicado PTQVI.
 */
export function createPtqviSeederEngine({
  torrentsDir,
  dataDir,
  wireManager,
  paymentEngine = null,
  config = {}
} = {}) {
  const events = new EventEmitter();
  const absTorrentsDir = path.resolve(torrentsDir);
  const registry = createSeederRegistry(dataDir);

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

  const inFlightSeeds = new Map();
  const inFlightMagnets = new Map();

  client.on("error", (err) => {
    console.error(`[PTQVI SEEDER ERROR] ${err?.message || err}`);
    events.emit("error", err);
  });

  function findActiveTorrent(infoHashOrMagnet) {
    const raw = String(infoHashOrMagnet || "").trim();
    if (!raw || !Array.isArray(client.torrents)) return null;

    const targetHash = extractBtihFromMagnet(raw) || normalizeInfoHash(raw);
    if (!targetHash) return null;

    return client.torrents.find((t) => normalizeInfoHash(t?.infoHash) === targetHash) || null;
  }

  /**
   * Vincula extensión BEP-10 (nanflix_xno_wire) y contabilidad de 16 KB a cada peer.
   */
  function attachWireTracking(torrent) {
    if (!torrent || typeof torrent.on !== "function" || torrent._ptqviTracked) return;
    torrent._ptqviTracked = true;

    const getHash = () => normalizeInfoHash(torrent.infoHash);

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
   * Registra políticas económicas, persiste en seeding-registry.json y vincula BEP-10.
   */
  function finalizeAndPersist(torrent, metadata) {
    attachWireTracking(torrent);

    if (paymentEngine?.setTorrentEconomicPolicy) {
      paymentEngine.setTorrentEconomicPolicy(metadata.infoHash, {
        creatorWallet: metadata.creatorWallet,
        isCommunityFree: !metadata.creatorWallet
      });
    }

    return registry.upsert(metadata);
  }

  /**
   * Siembra un archivo local en disco generando un .torrent BEP-3 en Buffer.
   */
  function seedLocalFile(
    filePath,
    { name = "", creatorWallet = "", role = "REEL", copyToStore = true } = {}
  ) {
    const rawPath = String(filePath || "").trim();
    if (!rawPath) {
      return Promise.reject(new Error("Ruta de archivo vacía al intentar sembrar."));
    }

    const resolvedSrc = path.resolve(rawPath);
    if (!fs.existsSync(resolvedSrc) || !fs.statSync(resolvedSrc).isFile()) {
      return Promise.reject(
        new Error(`El archivo a sembrar no existe o no es válido: ${resolvedSrc}`)
      );
    }

    const existingEntry = registry.findByFilePath(resolvedSrc);
    if (existingEntry) {
      const activeTorrent = findActiveTorrent(existingEntry.infoHash);
      if (activeTorrent) {
        attachWireTracking(activeTorrent);
        return Promise.resolve({ ...existingEntry, torrent: activeTorrent });
      }
    }

    const safeBaseName = sanitizeFilename(path.basename(resolvedSrc));
    const targetPath = copyToStore
      ? resolveUniqueTargetPath(absTorrentsDir, safeBaseName, resolvedSrc)
      : resolvedSrc;

    if (inFlightSeeds.has(targetPath)) {
      return inFlightSeeds.get(targetPath);
    }

    const task = (async () => {
      const cleanCreator = normalizeCreatorWallet(creatorWallet);
      let copiedFileCreated = false;

      if (copyToStore) {
        await fs.promises.mkdir(absTorrentsDir, { recursive: true });
        if (resolvedSrc !== targetPath) {
          await fs.promises.copyFile(resolvedSrc, targetPath);
          copiedFileCreated = true;
        }
      }

      const displayName = String(name || safeBaseName).trim() || safeBaseName;

      try {
        const built = await buildTorrentBufferFromFile(targetPath, announceTrackers);
        console.log(
          `[PTQVI SEEDER] Descriptor BEP-3 generado para "${displayName}" (${(built.fileSize / (1024 * 1024)).toFixed(1)} MB)`
        );

        const alreadyActive = findActiveTorrent(built.infoHash);
        if (alreadyActive) {
          const magnetURI = buildNanflixMagnetURI({
            infoHash: built.infoHash,
            name: displayName,
            creatorWallet: cleanCreator,
            trackers: announceTrackers
          });
          const saved = finalizeAndPersist(alreadyActive, {
            infoHash: built.infoHash,
            name: displayName,
            filePath: targetPath,
            magnetURI,
            creatorWallet: cleanCreator,
            role,
            sizeBytes: built.fileSize
          });
          return { ...saved, torrent: alreadyActive };
        }

        return await new Promise((resolve, reject) => {
          let settled = false;

          const fail = (err) => {
            if (settled) return;
            settled = true;
            reject(err instanceof Error ? err : new Error(String(err)));
          };

          let torrent;
          try {
            torrent = client.add(built.torrentBuffer, {
              path: path.dirname(targetPath),
              announce: announceTrackers
            });
          } catch (addErr) {
            return fail(addErr);
          }

          if (!torrent || typeof torrent.once !== "function") {
            return fail("WebTorrent no devolvió una instancia válida al añadir el .torrent.");
          }

          torrent.once("error", fail);

          const onReady = () => {
            if (settled) return;
            settled = true;

            const infoHash = normalizeInfoHash(torrent.infoHash) || built.infoHash;
            const magnetURI = buildNanflixMagnetURI({
              infoHash,
              name: displayName,
              creatorWallet: cleanCreator,
              trackers: announceTrackers
            });

            const saved = finalizeAndPersist(torrent, {
              infoHash,
              name: displayName,
              filePath: targetPath,
              magnetURI,
              creatorWallet: cleanCreator,
              role,
              sizeBytes: torrent.length || built.fileSize
            });

            console.log(
              `[PTQVI SEEDER] Sembrando "${displayName}" (${infoHash.slice(0, 12)}...) | Peers: ${torrent.numPeers}`
            );
            events.emit("torrent:seeding", saved);

            resolve({ ...saved, torrent });
          };

          if (torrent.ready) {
            onReady();
          } else {
            torrent.once("ready", onReady);
          }
        });
      } catch (seedErr) {
        if (copiedFileCreated && fs.existsSync(targetPath)) {
          try {
            await fs.promises.unlink(targetPath);
          } catch {}
        }
        throw seedErr;
      }
    })().finally(() => {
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

    let cleanCreator = "";
    try {
      cleanCreator = normalizeCreatorWallet(creatorWallet);
    } catch (walletErr) {
      return Promise.reject(walletErr);
    }

    if (inFlightMagnets.has(btih)) {
      return inFlightMagnets.get(btih);
    }

    const existing = findActiveTorrent(btih);
    if (existing) {
      const existingHash = normalizeInfoHash(existing.infoHash) || btih;
      const stored = registry.get(existingHash);
      attachWireTracking(existing);
      return Promise.resolve({
        infoHash: existingHash,
        name: existing.name || stored?.name || "Rollo Activo",
        magnetURI: existing.magnetURI || cleanMagnet,
        torrent: existing
      });
    }

    const task = new Promise((resolve, reject) => {
      fs.mkdirSync(absTorrentsDir, { recursive: true });

      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        reject(err instanceof Error ? err : new Error(String(err)));
      };

      let torrent;
      try {
        torrent = client.add(cleanMagnet, {
          path: absTorrentsDir,
          announce: announceTrackers
        });
      } catch (addErr) {
        return fail(addErr);
      }

      if (!torrent || typeof torrent.once !== "function") {
        return fail("WebTorrent no pudo inicializar el torrent desde el enlace magnético.");
      }

      torrent.once("error", fail);

      const onReady = () => {
        if (settled) return;
        settled = true;

        const infoHash = normalizeInfoHash(torrent.infoHash) || btih;
        const safeFileName = sanitizeFilename(torrent.name, `Rollo_${infoHash.slice(0, 8)}`);
        const files = Array.isArray(torrent.files) ? torrent.files : [];
        const primaryFile =
          files.find((f) => VIDEO_EXT_REGEX.test(f.name)) ||
          (files.length === 1 ? files[0] : null);

        const resolvedFilePath = primaryFile?.path
          ? path.join(absTorrentsDir, primaryFile.path)
          : path.join(absTorrentsDir, safeFileName);

        const saved = finalizeAndPersist(torrent, {
          infoHash,
          name: torrent.name || safeFileName,
          filePath: resolvedFilePath,
          magnetURI: torrent.magnetURI || cleanMagnet,
          creatorWallet: cleanCreator,
          role,
          sizeBytes: torrent.length || 0
        });

        console.log(
          `[PTQVI SEEDER] Descargando/Replicando "${saved.name}" (${infoHash.slice(0, 12)}...)`
        );
        events.emit("torrent:added", saved);

        resolve({ ...saved, torrent });
      };

      if (torrent.ready) {
        onReady();
      } else {
        torrent.once("ready", onReady);
      }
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
      const target = findActiveTorrent(raw);
      const normalizedHash =
        normalizeInfoHash(target?.infoHash) || extractBtihFromMagnet(raw) || normalizeInfoHash(raw);

      const storedEntry = normalizedHash ? registry.remove(normalizedHash) : null;

      if (normalizedHash && paymentEngine?.clearTorrentEconomicPolicy) {
        paymentEngine.clearTorrentEconomicPolicy(normalizedHash);
      }

      const cleanupStoredPath = () => {
        if (!deleteFiles || !storedEntry?.filePath) return;
        const absFile = path.resolve(storedEntry.filePath);
        if (isSubPath(absTorrentsDir, absFile) && fs.existsSync(absFile)) {
          try {
            fs.rmSync(absFile, { recursive: true, force: true });
          } catch (err) {
            console.warn(`[PTQVI SEEDER] No se pudo borrar archivo residual: ${err.message}`);
          }
        }
      };

      if (!target) {
        cleanupStoredPath();
        return resolve(Boolean(storedEntry));
      }

      client.remove(target, { destroyStore: deleteFiles }, (err) => {
        if (err) {
          console.warn(`[PTQVI SEEDER] Aviso retirando torrent: ${err.message}`);
        }
        cleanupStoredPath();
        events.emit("torrent:removed", { infoHash: normalizedHash });
        resolve(true);
      });
    });
  }

  /**
   * Restaura al arrancar todas las bobinas registradas previamente en disco.
   */
  async function restorePersistedTorrents() {
    const entries = registry.listAll();
    if (entries.length === 0) return 0;

    let restored = 0;
    for (const entry of entries) {
      try {
        const alreadyActive = findActiveTorrent(entry.infoHash);
        if (alreadyActive) {
          attachWireTracking(alreadyActive);
          restored++;
          continue;
        }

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
      .filter((t) => Boolean(normalizeInfoHash(t?.infoHash)))
      .map((t) => {
        const hash = normalizeInfoHash(t.infoHash);
        const meta = registry.get(hash) || {};
        const peersSnapshot = wireManager?.getSwarmSnapshot
          ? wireManager.getSwarmSnapshot(hash)
          : [];

        return {
          infoHash: hash,
          name: t.name || meta.name || hash.slice(0, 12),
          role: meta.role || "REEL",
          magnetURI: meta.magnetURI || t.magnetURI || "",
          creatorWallet: meta.creatorWallet || "",
          sizeBytes: t.length || meta.sizeBytes || 0,
          progress: Number(((t.progress || 0) * 100).toFixed(1)),
          done: Boolean(t.done || t.progress >= 1),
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
    findActiveTorrent,
    seedLocalFile,
    addMagnetToNode,
    removeTorrent,
    restorePersistedTorrents,
    getSwarmTelemetry,
    stop
  };
}
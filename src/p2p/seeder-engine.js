/* ========================================================================
   PTQVI NODE — MOTOR WEBTORRENT PERSISTENTE EN DISCO + BEP-10 + MONITORÍA
   ubicacion: src/p2p/seeder-engine.js
   ======================================================================== */

import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import WebTorrent from "webtorrent";
import { WIRE_CHUNK_BYTES } from "./wire-handshake.js";
import { buildNanflixMagnetURI } from "../nano/wallet.js";
import { buildTorrentBufferFromFile } from "./torrent-builder.js";
import { createSeederRegistry, normalizeInfoHash } from "./seeder-registry.js";
import {
  VIDEO_EXT_REGEX,
  extractBtihFromMagnet,
  extractCreatorWalletFromMagnet,
  buildCanonicalMagnet,
  sanitizeFilename,
  normalizeCreatorWallet,
  isSubPath,
  resolveUniqueTargetPath
} from "./seeder-utils.js";
import { createSeederWireGate } from "./seeder-wire-gate.js";

const MAX_BROWSER_MONITOR_LOGS = 120;

function extractTrackersFromMagnet(magnetURI) {
  const trackers = [];
  try {
    const query = String(magnetURI || "").split("?")[1] || "";
    const params = new URLSearchParams(query);
    for (const tr of params.getAll("tr")) {
      const clean = String(tr || "").trim();
      if (clean && !/tracker\.btorrent\.xyz/i.test(clean)) {
        trackers.push(clean);
      }
    }
  } catch {}
  return trackers;
}

/**
 * Crea el motor P2P persistente en disco para el nodo dedicado PTQVI.
 */
export function createPtqviSeederEngine({
  torrentsDir,
  dataDir,
  wireManager,
  paymentEngine = null,
  trustVerifier = null,
  config = {}
} = {}) {
  const events = new EventEmitter();
  const absTorrentsDir = path.resolve(torrentsDir);
  const registry = createSeederRegistry(dataDir);

  const trackerPort = config?.network?.trackerWsPort || 8000;
  const localTrackerUrl = `ws://127.0.0.1:${trackerPort}`;
  const bootstrapTrackers = Array.isArray(config?.p2p?.bootstrapTrackers)
    ? config.p2p.bootstrapTrackers.filter((u) => !/tracker\.btorrent\.xyz/i.test(String(u)))
    : [
        "wss://tracker.openwebtorrent.com",
        "wss://tracker.webtorrent.dev"
      ];

  const announceTrackers = Array.from(new Set([localTrackerUrl, ...bootstrapTrackers]));

  // Única instancia WebTorrent con DHT habilitado; descarga condicionada por seeder-wire-gate.js
  const client = new WebTorrent({ dht: true });

  const inFlightSeeds = new Map();
  const inFlightMagnets = new Map();

  // Buffer circular de logs estructurados para monitoría desde el navegador (/api/torrents)
  const monitorLogs = [];
  let logSeq = 0;

  function pushMonitorLog(level, stage, message, meta = {}) {
    const entry = {
      id: ++logSeq,
      ts: new Date().toISOString(),
      level,
      stage,
      message,
      ...meta
    };
    monitorLogs.push(entry);
    if (monitorLogs.length > MAX_BROWSER_MONITOR_LOGS) {
      monitorLogs.shift();
    }
    events.emit("log", entry);

    const prefix = `[PTQVI SEEDER // ${stage}]`;
    if (level === "error") {
      console.error(prefix, message);
    } else if (level === "warn") {
      console.warn(prefix, message);
    } else {
      console.log(prefix, message);
    }
    return entry;
  }

  const { isPeerAuthorizedForTransfer, attachWireTracking } = createSeederWireGate({
    wireManager,
    trustVerifier,
    pushMonitorLog
  });

  client.on("error", (err) => {
    pushMonitorLog("error", "CLIENT", err?.message || String(err));
    events.emit("error", err);
  });

  function findActiveTorrent(infoHashOrMagnet) {
    const raw = String(infoHashOrMagnet || "").trim();
    if (!raw || !Array.isArray(client.torrents)) return null;

    const targetHash = extractBtihFromMagnet(raw) || normalizeInfoHash(raw);
    if (!targetHash) return null;

    return client.torrents.find((t) => normalizeInfoHash(t?.infoHash) === targetHash) || null;
  }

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
   * Siembra un archivo local en disco generando un .torrent BEP-3 en Buffer,
   * respetando el pieceLength original cuando se restaura desde disco.
   */
  function seedLocalFile(
    filePath,
    {
      name = "",
      creatorWallet = "",
      role = "REEL",
      copyToStore = true,
      pieceLength = 0,
      expectedInfoHash = ""
    } = {}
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
      const forcedPieceLength = Math.max(0, Math.floor(Number(pieceLength) || 0));
      const normalizedExpectedHash = normalizeInfoHash(expectedInfoHash);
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
        const buildOpts = forcedPieceLength > 0 ? { pieceLength: forcedPieceLength } : {};
        const built = await buildTorrentBufferFromFile(targetPath, announceTrackers, buildOpts);
        if (!built?.torrentBuffer || !(built.torrentBuffer instanceof Uint8Array)) {
          throw new Error("El generador BEP-3 no devolvió un Buffer .torrent válido.");
        }

        if (normalizedExpectedHash && built.infoHash !== normalizedExpectedHash) {
          throw new Error(
            `El infoHash calculado (${built.infoHash.slice(0, 12)}...) no coincide con el esperado (${normalizedExpectedHash.slice(0, 12)}...).`
          );
        }

        pushMonitorLog(
          "info",
          "BEP3-BUILD",
          `Descriptor BEP-3 generado para "${displayName}" (${(built.fileSize / (1024 * 1024)).toFixed(1)} MB | pieza ${Math.round(built.pieceLength / 1024)} KB)`,
          { infoHash: built.infoHash, sizeBytes: built.fileSize, pieceLength: built.pieceLength }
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
            sizeBytes: built.fileSize,
            pieceLength: built.pieceLength,
            completed: true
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

          attachWireTracking(torrent);
          torrent.once("error", fail);

          const onReady = () => {
            if (settled) return;
            settled = true;

            const infoHash = normalizeInfoHash(torrent.infoHash) || built.infoHash;
            const effectivePieceLength = Number(torrent.pieceLength) || built.pieceLength;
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
              sizeBytes: torrent.length || built.fileSize,
              pieceLength: effectivePieceLength,
              completed: true
            });

            pushMonitorLog(
              "info",
              "SEEDING",
              `Sembrando "${displayName}" (${infoHash.slice(0, 12)}...) | Peers: ${torrent.numPeers}`,
              { infoHash, numPeers: torrent.numPeers, pieceLength: effectivePieceLength }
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
  function addMagnetToNode(magnetURI, { role = "REEL", creatorWallet = "", name = "" } = {}) {
    const cleanMagnet = String(magnetURI || "").trim();
    const btih = extractBtihFromMagnet(cleanMagnet);

    if (!btih) {
      return Promise.reject(
        new Error("Enlace magnético inválido: se requiere 'magnet:?xt=urn:btih:<hash_40_hex>'.")
      );
    }

    let cleanCreator = "";
    try {
      cleanCreator = normalizeCreatorWallet(
        creatorWallet || extractCreatorWalletFromMagnet(cleanMagnet)
      );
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
        name: existing.name || stored?.name || name || "Rollo Activo",
        magnetURI: stored?.magnetURI || existing.magnetURI || cleanMagnet,
        torrent: existing
      });
    }

    const mergedTrackers = Array.from(
      new Set([...announceTrackers, ...extractTrackersFromMagnet(cleanMagnet)])
    );

    const canonicalMagnet = buildCanonicalMagnet(btih, {
      name: String(name || "").trim(),
      creatorWallet: cleanCreator,
      trackers: mergedTrackers
    });

    const task = new Promise((resolve, reject) => {
      fs.mkdirSync(absTorrentsDir, { recursive: true });

      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        pushMonitorLog(
          "error",
          "MAGNET-ERR",
          `Fallo en enjambre ${btih.slice(0, 12)}: ${err?.message || err}`,
          { infoHash: btih }
        );
        reject(err instanceof Error ? err : new Error(String(err)));
      };

      pushMonitorLog(
        "info",
        "MAGNET-ADD",
        `Buscando peers vía Trackers + DHT para ${btih.slice(0, 12)}...`,
        { infoHash: btih, trackers: mergedTrackers }
      );

      let torrent;
      try {
        torrent = client.add(canonicalMagnet, {
          path: absTorrentsDir,
          announce: mergedTrackers
        });
      } catch (addErr) {
        return fail(addErr);
      }

      if (!torrent || typeof torrent.once !== "function") {
        return fail("WebTorrent no pudo inicializar el torrent desde el enlace magnético.");
      }

      attachWireTracking(torrent);
      torrent.once("error", fail);

      const markCompletedInRegistry = () => {
        const infoHash = normalizeInfoHash(torrent.infoHash) || btih;
        const current = registry.get(infoHash);
        if (current) {
          registry.upsert({
            ...current,
            sizeBytes: torrent.length || current.sizeBytes || 0,
            pieceLength: Number(torrent.pieceLength) || current.pieceLength || 0,
            completed: true
          });
        }
        events.emit("torrent:completed", { infoHash });
      };

      torrent.once("done", markCompletedInRegistry);

      const onReady = () => {
        if (settled) return;
        settled = true;

        const infoHash = normalizeInfoHash(torrent.infoHash) || btih;
        const safeFileName = sanitizeFilename(torrent.name || name, `Rollo_${infoHash.slice(0, 8)}`);
        const files = Array.isArray(torrent.files) ? torrent.files : [];
        const primaryFile =
          files.find((f) => VIDEO_EXT_REGEX.test(f.name)) ||
          (files.length === 1 ? files[0] : null);

        const resolvedFilePath = primaryFile?.path
          ? path.join(absTorrentsDir, primaryFile.path)
          : path.join(absTorrentsDir, safeFileName);

        const persistedMagnet = buildCanonicalMagnet(infoHash, {
          name: torrent.name || name || safeFileName,
          creatorWallet: cleanCreator,
          trackers: mergedTrackers
        });

        const isDoneNow = Boolean(torrent.done || torrent.progress >= 1);
        const pieceLength = Number(torrent.pieceLength) || 0;

        const saved = finalizeAndPersist(torrent, {
          infoHash,
          name: torrent.name || name || safeFileName,
          filePath: resolvedFilePath,
          magnetURI: persistedMagnet,
          creatorWallet: cleanCreator,
          role,
          sizeBytes: torrent.length || 0,
          pieceLength,
          completed: isDoneNow
        });

        pushMonitorLog(
          "info",
          isDoneNow ? "SEEDING" : "REPLICATING",
          `${isDoneNow ? "Sembrando" : "Descargando/Replicando"} "${saved.name}" (${infoHash.slice(0, 12)}...) | Peers: ${torrent.numPeers}`,
          { infoHash, numPeers: torrent.numPeers, sizeBytes: saved.sizeBytes, pieceLength, completed: isDoneNow }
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
            pushMonitorLog("warn", "CLEANUP", `No se pudo borrar archivo residual: ${err.message}`);
          }
        }
      };

      if (!target) {
        cleanupStoredPath();
        return resolve(Boolean(storedEntry));
      }

      client.remove(target, { destroyStore: deleteFiles }, (err) => {
        if (err) {
          pushMonitorLog("warn", "REMOVE", `Aviso retirando torrent: ${err.message}`);
        }
        cleanupStoredPath();
        pushMonitorLog(
          "info",
          "REMOVED",
          `Bobina retirada del enjambre: ${normalizedHash.slice(0, 12)}...`
        );
        events.emit("torrent:removed", { infoHash: normalizedHash });
        resolve(true);
      });
    });
  }

  /**
   * Restaura al arrancar todas las bobinas registradas previamente en disco.
   * Conserva el pieceLength original para mantener idéntico el infoHash.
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
          continue;
        }

        const hasFile =
          Boolean(entry.filePath) &&
          fs.existsSync(entry.filePath) &&
          fs.statSync(entry.filePath).isFile();
        const diskSize = hasFile ? fs.statSync(entry.filePath).size : 0;
        const expectedSize = Number(entry.sizeBytes) || 0;
        const isCompleteOnDisk =
          hasFile &&
          entry.completed !== false &&
          (expectedSize === 0 || diskSize === expectedSize);

        if (isCompleteOnDisk) {
          await seedLocalFile(entry.filePath, {
            name: entry.name,
            creatorWallet: entry.creatorWallet,
            role: entry.role,
            copyToStore: false,
            pieceLength: entry.pieceLength,
            expectedInfoHash: entry.infoHash
          });
          restored++;
        } else if (entry.magnetURI && extractBtihFromMagnet(entry.magnetURI)) {
          if (hasFile && expectedSize > 0 && diskSize !== expectedSize) {
            pushMonitorLog(
              "warn",
              "RESTORE",
              `Archivo parcial detectado para "${entry.name}" (${(diskSize / (1024 * 1024)).toFixed(1)} / ${(expectedSize / (1024 * 1024)).toFixed(1)} MB). Reanudando descarga por magnet...`
            );
          }
          await addMagnetToNode(entry.magnetURI, {
            role: entry.role,
            creatorWallet: entry.creatorWallet,
            name: entry.name
          });
          restored++;
        }
      } catch (err) {
        pushMonitorLog("warn", "RESTORE", `No se pudo restaurar "${entry.name}": ${err.message}`);
      }
    }
    return restored;
  }

  /**
   * Telemetría detallada de enjambres activos y logs recientes para la API HTTP y el navegador.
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

        const sizeBytes = t.length || meta.sizeBytes || 0;
        const downloadedBytes = t.downloaded || 0;

        return {
          infoHash: hash,
          name: t.name || meta.name || hash.slice(0, 12),
          role: meta.role || "REEL",
          magnetURI: meta.magnetURI || t.magnetURI || "",
          creatorWallet: meta.creatorWallet || "",
          sizeBytes,
          sizeMB: Number((sizeBytes / (1024 * 1024)).toFixed(2)),
          downloadedMB: Number((downloadedBytes / (1024 * 1024)).toFixed(2)),
          progress: Number(((t.progress || 0) * 100).toFixed(1)),
          done: Boolean(t.done || t.progress >= 1),
          numPeers: t.numPeers || 0,
          verifiedPeers: peersSnapshot.filter((p) => isPeerAuthorizedForTransfer(hash, p.peerId)).length,
          downloadSpeedKB: Number(((t.downloadSpeed || 0) / 1024).toFixed(1)),
          uploadSpeedKB: Number(((t.uploadSpeed || 0) / 1024).toFixed(1)),
          uploadedChunks16KB: Math.round((t.uploaded || 0) / WIRE_CHUNK_BYTES),
          downloadedChunks16KB: Math.round(downloadedBytes / WIRE_CHUNK_BYTES),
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
      torrents,
      logs: monitorLogs.slice(-30)
    };
  }

  function stop() {
    return new Promise((resolve) => {
      if (client.destroyed) return resolve();

      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(forceTimer);
        console.log("[PTQVI SEEDER] Motor WebTorrent detenido limpiamente.");
        resolve();
      };

      const forceTimer = setTimeout(done, 4000);
      client.destroy(done);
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
    getRecentLogs: () => [...monitorLogs],
    stop
  };
}
/* ========================================================================
   PTQVI NODE — TRACKER DE SEÑALIZACIÓN WEBRTC (WEBSOCKET)
   ubicacion: src/tracker/tracker.js
   ======================================================================== */

import { Server } from "bittorrent-tracker";

const HEX_40_REGEX = /^[a-f0-9]{40}$/i;
const MAX_WS_SIGNALING_PAYLOAD_BYTES = 65536; // 64 KB máx. por mensaje de señalización WebRTC

function normalizeHash(rawHash) {
  if (!rawHash) return "";

  if (Buffer.isBuffer(rawHash) || rawHash instanceof Uint8Array) {
    return rawHash.length === 20 ? Buffer.from(rawHash).toString("hex").toLowerCase() : "";
  }

  const str = String(rawHash).trim();
  if (HEX_40_REGEX.test(str)) return str.toLowerCase();

  if (str.length === 20) {
    const hex = Buffer.from(str, "binary").toString("hex");
    return HEX_40_REGEX.test(hex) ? hex.toLowerCase() : "";
  }

  return "";
}

function countSwarmPeers(swarm) {
  if (!swarm?.peers) return 0;
  if (typeof swarm.peers.length === "number") {
    return swarm.peers.length;
  }
  if (swarm.peers.cache && typeof swarm.peers.cache === "object") {
    return Object.keys(swarm.peers.cache).length;
  }
  return 0;
}

/**
 * Inicia el servidor tracker WebSocket para enjambres WebTorrent/WebRTC.
 *
 * @param {Object} options
 * @param {number} [options.port=8000] - Puerto de escucha WebSocket
 * @param {string} [options.host="0.0.0.0"] - Interfaz de red ("0.0.0.0" permite LAN/túneles)
 * @param {Iterable<string>|null} [options.allowedInfoHashes=null] - Lista blanca opcional de infoHashes
 * @param {number} [options.maxSwarms=500] - Límite máximo de enjambres simultáneos
 * @param {number} [options.maxPeersPerSwarm=200] - Límite de peers por enjambre
 */
export function startTrackerServer({
  port = 8000,
  host = "0.0.0.0",
  allowedInfoHashes = null,
  maxSwarms = 500,
  maxPeersPerSwarm = 200
} = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let stopPromise = null;

    let whitelist =
      allowedInfoHashes instanceof Set
        ? new Set([...allowedInfoHashes].map(normalizeHash).filter(Boolean))
        : Array.isArray(allowedInfoHashes)
        ? new Set(allowedInfoHashes.map(normalizeHash).filter(Boolean))
        : null;

    const server = new Server({
      udp: false, // Solo WebRTC (navegadores y nodos híbridos)
      http: false,
      ws: true,
      stats: false, // La telemetría se expone de forma privada en /api/status
      filter(infoHash, params, cb) {
        const normalized = normalizeHash(infoHash);
        if (!normalized) {
          return cb(new Error("InfoHash malformado rechazado por PTQVI Tracker."));
        }

        if (whitelist && whitelist.size > 0 && !whitelist.has(normalized)) {
          return cb(new Error("InfoHash no autorizado en este nodo PTQVI."));
        }

        const existingSwarm = server.torrents?.[normalized];
        if (!existingSwarm) {
          const currentSwarmCount = Object.keys(server.torrents || {}).length;
          if (currentSwarmCount >= maxSwarms) {
            return cb(new Error("Límite de enjambres activos alcanzado en este tracker."));
          }
        } else {
          const peerCount = countSwarmPeers(existingSwarm);
          if (peerCount >= maxPeersPerSwarm) {
            return cb(new Error("Límite de peers alcanzado para este enjambre."));
          }
        }

        cb(null);
      }
    });

    // Acotar tamaño máximo de payload WebSocket para proteger señalización SDP
    if (server.ws?.options) {
      server.ws.options.maxPayload = MAX_WS_SIGNALING_PAYLOAD_BYTES;
    }

    server.on("error", (err) => {
      console.error(`[PTQVI TRACKER ERROR] ${err.message}`);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    server.on("warning", (err) => {
      console.warn(`[PTQVI TRACKER WARN] ${err.message}`);
    });

    server.on("start", (addr, params) => {
      const normalized = normalizeHash(params?.info_hash);
      const hashPreview = normalized ? normalized.slice(0, 12) : "desconocido";
      console.log(`[PTQVI TRACKER] Peer conectado (${addr}) -> Swarm ${hashPreview}...`);
    });

    server.on("listening", () => {
      settled = true;
      const boundPort =
        server.ws?.address?.()?.port || server.http?.address?.()?.port || port;

      console.log(`[PTQVI TRACKER] Señalización WebRTC activa en ws://${host}:${boundPort}`);

      resolve({
        server,
        allowInfoHash(infoHash) {
          const h = normalizeHash(infoHash);
          if (!h) return false;
          if (!whitelist) whitelist = new Set();
          whitelist.add(h);
          return true;
        },
        disallowInfoHash(infoHash) {
          const h = normalizeHash(infoHash);
          if (whitelist && h) whitelist.delete(h);
        },
        setOpenMode() {
          whitelist = null;
        },
        getAllowedInfoHashes() {
          return whitelist ? Array.from(whitelist) : null;
        },
        getStats() {
          const swarms = Object.keys(server.torrents || {});
          let activePeers = 0;
          for (const hash of swarms) {
            activePeers += countSwarmPeers(server.torrents[hash]);
          }
          return {
            running: Boolean(server.ws),
            host,
            port: boundPort,
            restrictedMode: Boolean(whitelist && whitelist.size > 0),
            activeSwarms: swarms.length,
            activePeers
          };
        },
        stop() {
          if (stopPromise) return stopPromise;

          stopPromise = new Promise((res) => {
            if (server.ws?.clients) {
              for (const wsClient of server.ws.clients) {
                try {
                  wsClient.terminate();
                } catch {}
              }
            }

            const fallbackTimer = setTimeout(() => {
              console.warn("[PTQVI TRACKER] Cierre forzado tras tiempo de espera.");
              res();
            }, 2000);
            fallbackTimer.unref();

            try {
              server.close(() => {
                clearTimeout(fallbackTimer);
                console.log("[PTQVI TRACKER] Servidor WebSocket detenido.");
                res();
              });
            } catch {
              clearTimeout(fallbackTimer);
              res();
            }
          });

          return stopPromise;
        }
      });
    });

    server.listen(port, host);
  });
}
/* ========================================================================
   PTQVI NODE — TRACKER DE SEÑALIZACIÓN WEBRTC (WEBSOCKET)
   ubicacion: src/tracker/tracker.js
   ======================================================================== */

import { Server } from "bittorrent-tracker";

/**
 * Inicia el servidor tracker WebSocket para enjambres WebTorrent/WebRTC.
 *
 * @param {Object} options
 * @param {number} [options.port=8000] - Puerto de escucha WebSocket
 * @param {string} [options.host="0.0.0.0"] - Interfaz de red ("0.0.0.0" permite LAN/Android)
 * @param {Set<string>|null} [options.allowedInfoHashes=null] - Lista blanca opcional de infoHashes
 * @returns {Promise<{
 *   server: Server,
 *   getStats: () => Object,
 *   stop: () => Promise<void>
 * }>}
 */
export function startTrackerServer({
  port = 8000,
  host = "0.0.0.0",
  allowedInfoHashes = null
} = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;

    const server = new Server({
      udp: false, // Solo WebRTC (navegadores y nodos híbridos)
      http: false,
      ws: true,
      stats: false, // Desactivamos el servidor HTTP interno de stats; lo expone la API de PTQVI
      filter(infoHash, params, cb) {
        if (allowedInfoHashes instanceof Set && allowedInfoHashes.size > 0) {
          const normalized = String(infoHash || "").toLowerCase();
          if (!allowedInfoHashes.has(normalized)) {
            return cb(new Error("InfoHash no autorizado en este nodo PTQVI."));
          }
        }
        cb(null);
      }
    });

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
      const hashPreview = params?.info_hash
        ? Buffer.from(params.info_hash, "binary").toString("hex").slice(0, 12)
        : "desconocido";
      console.log(`[PTQVI TRACKER] Peer conectado (${addr}) -> Swarm ${hashPreview}...`);
    });

    server.on("listening", () => {
      settled = true;
      console.log(`[PTQVI TRACKER] Señalización WebRTC activa en ws://${host}:${port}`);

      resolve({
        server,
        getStats() {
          const swarms = Object.keys(server.torrents || {});
          let activePeers = 0;
          for (const hash of swarms) {
            const swarm = server.torrents[hash];
            if (swarm && swarm.peers) {
              activePeers += swarm.peers.length || Object.keys(swarm.peers).length || 0;
            }
          }
          return {
            running: true,
            host,
            port,
            activeSwarms: swarms.length,
            activePeers
          };
        },
        stop() {
          return new Promise((res) => {
            server.close(() => {
              console.log("[PTQVI TRACKER] Servidor WebSocket detenido.");
              res();
            });
          });
        }
      });
    });

    server.listen(port, host);
  });
}
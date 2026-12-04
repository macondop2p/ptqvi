/* ========================================================================
   PTQVI NODE — ADUANA BEP-10 (GATE PGP + NANO XNO) Y CONTABILIDAD 16 KB
   ubicacion: src/p2p/seeder-wire-gate.js
   ======================================================================== */

import { isStrictNanoAddress } from "../nano/wallet.js";
import { normalizeInfoHash } from "./seeder-registry.js";
import { resolveWirePeerId, peerIdToHex } from "./wire-handshake.js";

const BEP10_HANDSHAKE_TIMEOUT_MS = 8000;
const BEP10_RECHECK_INTERVAL_MS = 500;
const WIRE_LOG_COOLDOWN_MS = 15000;
const PGP_FINGERPRINT_40_REGEX = /^[A-F0-9]{40}$/;

export function createSeederWireGate({
  wireManager,
  trustVerifier = null,
  pushMonitorLog
} = {}) {
  const peerLogCooldowns = new Map();

  function shouldLogGateTimeout(infoHash, peerId) {
    const cleanHash = normalizeInfoHash(infoHash) || "unknown-hash";
    const hexId = peerIdToHex(peerId);
    // Agrupar por enjambre + prefijo de cliente (8 bytes / 16 hex, ej. 2d5757303130392d = -WW0109-)
    // para evitar ráfagas cuando WebTorrent genera sufijos aleatorios al reconectar
    const clientPrefix = hexId ? hexId.slice(0, 16) : "unknown-client";
    const key = `${cleanHash}:${clientPrefix}`;

    const now = Date.now();
    const lastTs = peerLogCooldowns.get(key) || 0;
    if (now - lastTs < WIRE_LOG_COOLDOWN_MS) {
      return false;
    }
    peerLogCooldowns.set(key, now);

    if (peerLogCooldowns.size > 500) {
      for (const [k, ts] of peerLogCooldowns.entries()) {
        if (now - ts >= WIRE_LOG_COOLDOWN_MS) peerLogCooldowns.delete(k);
      }
    }
    return true;
  }

  /**
   * Evalúa si el peer presentó billetera Nano (XNO) + huella PGP de 40 hex vía BEP-10
   * y verifica que no esté sancionado/revocado en trustVerifier.
   */
  function isPeerAuthorizedForTransfer(infoHash, peerId) {
    if (!wireManager?.getSwarmSnapshot) return false;
    const cleanHash = normalizeInfoHash(infoHash);
    const cleanPeerId = peerIdToHex(peerId);
    if (!cleanHash || !cleanPeerId) return false;

    const snapshot = wireManager.getSwarmSnapshot(cleanHash);
    if (!Array.isArray(snapshot)) return false;

    const peerRecord = snapshot.find((p) => peerIdToHex(p?.peerId) === cleanPeerId);
    if (!peerRecord) return false;

    const wallet = String(peerRecord.wallet || "")
      .trim()
      .toLowerCase()
      .replace(/^xrb_/, "nano_");
    const hasValidWallet = isStrictNanoAddress(wallet);

    const fingerprint = String(peerRecord.pgpFingerprint || "")
      .replace(/\s+/g, "")
      .toUpperCase();
    const hasValidFingerprint = PGP_FINGERPRINT_40_REGEX.test(fingerprint);

    if (!hasValidWallet || !hasValidFingerprint) {
      return false;
    }

    if (trustVerifier?.isFingerprintBanned && trustVerifier.isFingerprintBanned(fingerprint)) {
      return false;
    }

    return true;
  }

  /**
   * Vincula extensión BEP-10 (nanflix_xno_wire), gate PGP+XNO y contabilidad de 16 KB.
   */
  function attachWireTracking(torrent) {
    if (!torrent || typeof torrent.on !== "function" || torrent._ptqviTracked) return;
    torrent._ptqviTracked = true;

    const getHash = () => normalizeInfoHash(torrent.infoHash);
    let lastProgressMilestone = -1;

    torrent.on("error", (err) => {
      const h = getHash();
      pushMonitorLog("error", "SWARM-ERR", err?.message || String(err), { infoHash: h });
    });

    torrent.on("metadata", () => {
      const h = getHash();
      pushMonitorLog(
        "info",
        "METADATA",
        `Metadatos BEP-9 recibidos para "${torrent.name}" (${((torrent.length || 0) / (1024 * 1024)).toFixed(2)} MB).`,
        { infoHash: h, name: torrent.name, sizeBytes: torrent.length || 0 }
      );
    });

    torrent.on("warning", (warn) => {
      const h = getHash();
      const msg = warn?.message || String(warn);
      if (!/tracker\.btorrent\.xyz/i.test(msg)) {
        pushMonitorLog("warn", "SWARM-WARN", msg, { infoHash: h });
      }
    });

    torrent.on("download", () => {
      const h = getHash();
      const pct = Math.floor((torrent.progress || 0) * 100);
      const milestone = Math.floor(pct / 20) * 20;
      if (milestone > lastProgressMilestone && milestone > 0 && milestone < 100) {
        lastProgressMilestone = milestone;
        pushMonitorLog(
          "info",
          "DOWNLOAD",
          `Descarga "${torrent.name || h.slice(0, 12)}": ${pct}% (${(torrent.downloadSpeed / 1024).toFixed(1)} KB/s | Peers: ${torrent.numPeers}).`,
          { infoHash: h, progress: pct, numPeers: torrent.numPeers }
        );
      }
    });

    torrent.on("done", () => {
      const h = getHash();
      pushMonitorLog(
        "info",
        "SEEDING",
        `✔ Descarga completada al 100%. Sembrando "${torrent.name || h.slice(0, 12)}" en disco.`,
        { infoHash: h, sizeBytes: torrent.length || 0 }
      );
    });

    const bindSingleWire = (wire) => {
      if (!wire || wire._ptqviWireBound) return;
      wire._ptqviWireBound = true;

      const resolveCanonicalId = () => {
        const currentHash = getHash();
        if (currentHash && wireManager?.syncWireAliases) {
          return wireManager.syncWireAliases(currentHash, wire) || "unknown-peer";
        }
        return resolveWirePeerId(wire, "unknown-peer");
      };

      const connectedAt = Date.now();
      let authorized = false;
      let authTimer = null;

      // 1. Estrangular (choke) por defecto hasta validar credenciales BEP-10 (PGP + XNO)
      if (typeof wire.choke === "function") {
        wire.choke();
      }

      const originalOnRequest =
        typeof wire._onRequest === "function" ? wire._onRequest.bind(wire) : null;
      if (originalOnRequest) {
        wire._onRequest = (index, offset, length) => {
          if (!authorized) {
            if (typeof wire.choke === "function") wire.choke();
            return;
          }
          return originalOnRequest(index, offset, length);
        };
      }

      if (wireManager?.Extension) {
        try {
          wire.use(wireManager.Extension);
        } catch (err) {
          pushMonitorLog("warn", "BEP10", `No se pudo inyectar extensión BEP-10: ${err.message}`, {
            infoHash: getHash()
          });
        }
      }

      const tryAuthorizeNow = () => {
        if (authorized || wire.destroyed) return authorized;
        const currentHash = getHash();
        const currentPeerId = resolveCanonicalId();
        if (!currentHash || !currentPeerId) return false;

        if (isPeerAuthorizedForTransfer(currentHash, currentPeerId)) {
          authorized = true;
          if (authTimer) {
            clearInterval(authTimer);
            authTimer = null;
          }
          wireManager?.events?.off?.("peer:verified", onPeerVerified);

          if (typeof wire.unchoke === "function") {
            wire.unchoke();
          }
          pushMonitorLog(
            "info",
            "WIRE-CONNECT",
            `✔ Peer verificado (PGP + XNO) ${currentPeerId.slice(0, 16)}... habilitado en ${currentHash.slice(0, 12)}...`,
            { infoHash: currentHash, peerId: currentPeerId, type: wire.type || "webrtc" }
          );
          return true;
        }
        return false;
      };

      const onPeerVerified = ({ infoHash: verifiedHash }) => {
        if (verifiedHash === getHash()) {
          tryAuthorizeNow();
        }
      };

      wireManager?.events?.on?.("peer:verified", onPeerVerified);

      // 2. Bucle de respaldo y ventana de gracia de 8s para desconectar crawlers DHT sin credenciales
      authTimer = setInterval(() => {
        if (wire.destroyed) {
          clearInterval(authTimer);
          wireManager?.events?.off?.("peer:verified", onPeerVerified);
          return;
        }

        if (tryAuthorizeNow()) return;

        if (typeof wire.choke === "function" && !wire.amChoking) {
          wire.choke();
        }

        if (Date.now() - connectedAt >= BEP10_HANDSHAKE_TIMEOUT_MS) {
          clearInterval(authTimer);
          wireManager?.events?.off?.("peer:verified", onPeerVerified);

          const currentHash = getHash();
          const currentPeerId = resolveCanonicalId();
          if (shouldLogGateTimeout(currentHash, currentPeerId)) {
            console.debug(
              `[PTQVI BEP10-GATE] Túnel cerrado para peer ${String(currentPeerId).slice(0, 16)}... (sin credenciales PGP/XNO en ${BEP10_HANDSHAKE_TIMEOUT_MS}ms).`
            );
          }
          if (typeof wire.destroy === "function") {
            wire.destroy();
          }
        }
      }, BEP10_RECHECK_INTERVAL_MS);
      authTimer.unref?.();

      wire.on("upload", (bytes) => {
        if (!authorized) return;
        const currentHash = getHash();
        if (currentHash && bytes > 0 && wireManager?.recordChunkTransfer) {
          wireManager.recordChunkTransfer(currentHash, resolveCanonicalId(), "upload", bytes);
        }
      });

      wire.on("download", (bytes) => {
        if (!authorized) return;
        const currentHash = getHash();
        if (currentHash && bytes > 0 && wireManager?.recordChunkTransfer) {
          wireManager.recordChunkTransfer(currentHash, resolveCanonicalId(), "download", bytes);
        }
      });

      wire.once("close", () => {
        if (authTimer) clearInterval(authTimer);
        wireManager?.events?.off?.("peer:verified", onPeerVerified);
        wire._ptqviWireBound = false;

        const currentHash = getHash();
        const currentPeerId = resolveCanonicalId();
        if (authorized) {
          pushMonitorLog(
            "debug",
            "WIRE-CLOSE",
            `Peer verificado ${String(currentPeerId).slice(0, 16)}... desconectado de ${currentHash.slice(0, 12)}...`,
            { infoHash: currentHash, peerId: currentPeerId }
          );
        }
      });
    };

    if (Array.isArray(torrent.wires)) {
      torrent.wires.forEach(bindSingleWire);
    }
    torrent.on("wire", bindSingleWire);
  }

  return {
    isPeerAuthorizedForTransfer,
    attachWireTracking
  };
}
/* ============================================================================
   PTQVI NODE — ADUANA P2P BEP-10 (NANFLIX_XNO_WIRE) Y CONTROL DE UNCHOKE
   Ubicación: src/p2p/seeder-wire-gate.js
   ============================================================================ */

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const DEFAULT_HANDSHAKE_GRACE_MS = 8000;
const DEFAULT_LOG_COOLDOWN_MS = 30000;
const RECHECK_INTERVAL_MS = 500;

export function base32ToHex40(base32Str) {
  const clean = String(base32Str || "").trim().toUpperCase().replace(/=+$/, "");
  if (!/^[A-Z2-7]{32}$/.test(clean)) return "";
  let bits = 0;
  let value = 0;
  let hex = "";
  for (let i = 0; i < clean.length; i += 1) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]);
    if (idx === -1) return "";
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      hex += ((value >>> bits) & 0xff).toString(16).padStart(2, "0");
    }
  }
  return hex.length === 40 ? hex.toLowerCase() : "";
}

export function normalizeInfoHash(input) {
  if (!input) return "";
  if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
    const hex = Buffer.from(input).toString("hex").toLowerCase();
    return /^[0-9a-f]{40}$/.test(hex) ? hex : "";
  }
  const str = String(input).trim();
  if (/^[0-9a-fA-F]{40}$/.test(str)) {
    return str.toLowerCase();
  }
  if (/^[a-zA-Z2-7]{32}$/.test(str)) {
    return base32ToHex40(str);
  }
  return "";
}

export function normalizePeerIdHex(peerId) {
  if (!peerId) return "";
  if (Buffer.isBuffer(peerId) || peerId instanceof Uint8Array) {
    return Buffer.from(peerId).toString("hex").toLowerCase();
  }
  const str = String(peerId).trim();
  if (/^[0-9a-fA-F]{40}$/.test(str)) {
    return str.toLowerCase();
  }
  if (str.length === 20) {
    return Buffer.from(str, "utf8").toString("hex").toLowerCase();
  }
  return str.toLowerCase();
}

export function extractClientPrefix(peerIdHex) {
  const norm = normalizePeerIdHex(peerIdHex);
  if (!norm) return "unknown-client";
  return norm.slice(0, 16);
}

export function createSeederWireGate(deps = {}) {
  const {
    wireManager = null,
    wireHandshake = null,
    trustVerifier = null,
    pushMonitorLog = () => {},
    handshakeGraceMs = DEFAULT_HANDSHAKE_GRACE_MS,
    logCooldownMs = DEFAULT_LOG_COOLDOWN_MS
  } = deps;

  const wm = wireHandshake || wireManager;
  const cooldownMap = new Map();

  function logWithClientCooldown(infoHash, peerIdHex, level, tag, message, extraMeta = {}) {
    const hash = normalizeInfoHash(infoHash) || "unknown-hash";
    const prefix = extractClientPrefix(peerIdHex);
    const key = `${hash}:${prefix}`;
    const now = Date.now();
    const lastLoggedAt = cooldownMap.get(key) || 0;

    if (now - lastLoggedAt < logCooldownMs) {
      return false;
    }

    cooldownMap.set(key, now);
    if (cooldownMap.size > 500) {
      for (const [k, ts] of cooldownMap.entries()) {
        if (now - ts >= logCooldownMs * 2) cooldownMap.delete(k);
      }
    }

    pushMonitorLog(level, tag, message, {
      infoHash: hash,
      clientPrefix: prefix,
      ...extraMeta
    });
    return true;
  }

  function isPeerAuthorizedForTransfer(infoHash, canonicalPeerId) {
    const hash = normalizeInfoHash(infoHash);
    const peerHex = normalizePeerIdHex(canonicalPeerId);
    if (!hash || !peerHex || !wm) return false;

    let session = null;
    if (typeof wm.getPeerSession === "function") {
      session = wm.getPeerSession(hash, peerHex) || wm.getPeerSession(peerHex);
    } else if (typeof wm.getSwarmSnapshot === "function") {
      const snap = wm.getSwarmSnapshot(hash);
      const peers = Array.isArray(snap) ? snap : Array.isArray(snap?.peers) ? snap.peers : Object.values(snap?.peers || {});
      session = peers.find((p) => {
        const pId = normalizePeerIdHex(p?.peerId || p?.canonicalPeerId);
        const pHash = normalizeInfoHash(p?.infoHash);
        return pId === peerHex && (!pHash || pHash === hash);
      }) || null;
    }

    if (!session) return false;

    const wallet = String(session.wallet || session.walletAddress || session.nanoWallet || "")
      .trim()
      .toLowerCase()
      .replace(/^xrb_/, "nano_");
    const fingerprint = String(session.pgpFingerprint || session.fingerprint || "")
      .replace(/\s+/g, "")
      .toUpperCase();

    const hasValidWallet = /^nano_[13][13456789abcdefghijkmnopqrstuwxyz]{59}$/.test(wallet);
    const hasValidFingerprint = /^[0-9A-F]{40}$/.test(fingerprint);

    if (!hasValidWallet || !hasValidFingerprint) {
      return false;
    }

    if (trustVerifier) {
      if (typeof trustVerifier.isFingerprintBanned === "function" && trustVerifier.isFingerprintBanned(fingerprint)) {
        return false;
      }
      if (typeof trustVerifier.isRevoked === "function" && trustVerifier.isRevoked(fingerprint)) {
        return false;
      }
    }

    return Boolean(session.verified !== false);
  }

  function bindSingleWire(wire, torrent) {
    if (!wire || wire.__ptqviGateBound) return;
    wire.__ptqviGateBound = true;

    let authorized = false;
    let closed = false;
    let graceTimer = null;
    let recheckTimer = null;

    const getHash = () => normalizeInfoHash(torrent?.infoHash);
    const resolveCanonicalId = () => {
      const h = getHash();
      if (h && typeof wm?.syncWireAliases === "function") {
        return wm.syncWireAliases(h, wire) || normalizePeerIdHex(wire.peerId || wire.remotePeerId || wire._peerId);
      }
      return normalizePeerIdHex(wire.peerId || wire.remotePeerId || wire._peerId);
    };

    if (typeof wire.on === "function") {
      wire.on("error", (err) => {
        pushMonitorLog("debug", "WIRE-ERR", `Error de canal en peer: ${err?.message || err}`, {
          infoHash: getHash(),
          peerId: resolveCanonicalId().slice(0, 16)
        });
      });
    }

    // 1. Estrangular (choke) por defecto desde el primer milisegundo
    if (typeof wire.choke === "function") {
      wire.choke();
    }

    // 2. Interceptar wire.unchoke hasta superar BEP-10
    const originalUnchoke = typeof wire.unchoke === "function" ? wire.unchoke.bind(wire) : null;
    if (originalUnchoke) {
      wire.unchoke = () => {
        if (!authorized || closed) return;
        return originalUnchoke();
      };
    }

    // 3. Interceptar _onRequest hasta superar BEP-10 y verificar no revocación
    const originalOnRequest = typeof wire._onRequest === "function" ? wire._onRequest.bind(wire) : null;
    if (originalOnRequest) {
      wire._onRequest = (index, offset, length) => {
        if (!authorized || !recheckRevocation()) {
          if (typeof wire.choke === "function") wire.choke();
          return;
        }
        return originalOnRequest(index, offset, length);
      };
    }

    // 4. Inyectar extensión BEP-10 (nanflix_xno_wire)
    if (wm?.Extension && typeof wire.use === "function") {
      try {
        wire.use(wm.Extension);
      } catch (err) {
        pushMonitorLog("warn", "BEP10", `No se pudo inyectar extensión BEP-10: ${err.message}`, {
          infoHash: getHash()
        });
      }
    }

    function recheckRevocation() {
      if (!authorized) return false;
      const stillValid = isPeerAuthorizedForTransfer(getHash(), resolveCanonicalId());
      if (!stillValid) {
        authorized = false;
        pushMonitorLog(
          "warn",
          "BEP10-REVOKE",
          `Credencial PGP/XNO revocada en sesión activa. Cerrando túnel ${resolveCanonicalId().slice(0, 16)}...`,
          { infoHash: getHash() }
        );
        if (typeof wire.choke === "function") wire.choke();
        if (typeof wire.destroy === "function") wire.destroy();
        return false;
      }
      return true;
    }

    function tryAuthorizeNow() {
      if (authorized || closed || wire.destroyed) return authorized;
      const hash = getHash();
      const canonicalId = resolveCanonicalId();
      if (!hash || !canonicalId) return false;

      if (isPeerAuthorizedForTransfer(hash, canonicalId)) {
        authorized = true;
        if (graceTimer) {
          clearTimeout(graceTimer);
          graceTimer = null;
        }
        wm?.events?.off?.("peer:verified", onPeerVerified);

        if (originalUnchoke) {
          originalUnchoke();
        }
        pushMonitorLog(
          "info",
          "WIRE-CONNECT",
          `✔ Peer verificado (PGP + XNO) ${canonicalId.slice(0, 16)}... habilitado`,
          { infoHash: hash, peerId: canonicalId }
        );

        recheckTimer = setInterval(() => {
          if (closed || wire.destroyed) {
            clearInterval(recheckTimer);
            return;
          }
          recheckRevocation();
        }, RECHECK_INTERVAL_MS);
        recheckTimer.unref?.();
        return true;
      }
      return false;
    }

    const onPeerVerified = ({ infoHash: verifiedHash }) => {
      if (!verifiedHash || normalizeInfoHash(verifiedHash) === getHash()) {
        tryAuthorizeNow();
      }
    };

    wm?.events?.on?.("peer:verified", onPeerVerified);

    graceTimer = setTimeout(() => {
      if (closed || authorized || wire.destroyed) return;
      if (tryAuthorizeNow()) return;

      const hash = getHash();
      const canonicalId = resolveCanonicalId();
      const closedMsg = `Túnel cerrado para peer ${canonicalId.slice(0, 16)}... (sin credenciales PGP/XNO en ${handshakeGraceMs}ms).`;
      if (logWithClientCooldown(hash, canonicalId, "debug", "BEP10-GATE", closedMsg)) {
        console.debug(`[PTQVI BEP10-GATE] ${closedMsg}`);
      }
      if (typeof wire.destroy === "function") {
        wire.destroy();
      }
    }, handshakeGraceMs);
    graceTimer.unref?.();

    if (typeof wire.on === "function") {
      wire.on("upload", (bytes) => {
        if (!authorized) return;
        const hash = getHash();
        if (hash && bytes > 0 && typeof wm?.recordChunkTransfer === "function") {
          wm.recordChunkTransfer(hash, resolveCanonicalId(), "upload", bytes);
        }
      });

      wire.on("download", (bytes) => {
        if (!authorized) return;
        const hash = getHash();
        if (hash && bytes > 0 && typeof wm?.recordChunkTransfer === "function") {
          wm.recordChunkTransfer(hash, resolveCanonicalId(), "download", bytes);
        }
      });
    }

    if (typeof wire.once === "function") {
      wire.once("close", () => {
        closed = true;
        if (graceTimer) clearTimeout(graceTimer);
        if (recheckTimer) clearInterval(recheckTimer);
        wm?.events?.off?.("peer:verified", onPeerVerified);
        wire.__ptqviGateBound = false;
      });
    }

    tryAuthorizeNow();
  }

  function attachWireGateToTorrent(torrent) {
    if (!torrent || torrent.__ptqviTorrentGateAttached) return;
    torrent.__ptqviTorrentGateAttached = true;

    if (Array.isArray(torrent.wires)) {
      for (const existingWire of torrent.wires) {
        bindSingleWire(existingWire, torrent);
      }
    }

    if (typeof torrent.on === "function") {
      torrent.on("wire", (wire) => {
        bindSingleWire(wire, torrent);
      });
    }
  }

  return {
    attachWireGateToTorrent,
    attachWireTracking: attachWireGateToTorrent,
    bindSingleWire,
    isPeerAuthorizedForTransfer,
    normalizeInfoHash,
    normalizePeerIdHex,
    extractClientPrefix
  };
}
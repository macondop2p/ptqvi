/* ========================================================================
   PTQVI NODE — EXTENSIÓN WIRE BEP-10 (NANO XNO + REPUTACIÓN PGP)
   ubicacion: src/p2p/wire-handshake.js
   ======================================================================== */

import { EventEmitter } from "node:events";
import { isStrictNanoAddress } from "../nano/wallet.js";

export const EXTENSION_NAME = "nanflix_xno_wire";
export const WIRE_CHUNK_BYTES = 16384; // 16 KB estándar Wire
const MAX_WIRE_MESSAGE_BYTES = 4096;
const MITA_FLUSH_THRESHOLD_CHUNKS = 64; // Agrupar cada 1 MB (64 x 16 KB) para no saturar disco
const MAX_SEEN_RECEIPT_HASHES = 2048;

const PGP_FINGERPRINT_REGEX = /^[0-9A-F]{16,40}$/i;
const INFOHASH_HEX_REGEX = /^[0-9a-f]{40}$/i;
const PEER_ID_HEX_REGEX = /^[0-9a-f]{40}$/i;
const NANO_TX_HASH_REGEX = /^[0-9A-F]{64}$/i;

export const TRUST_STATES = Object.freeze({
  MINGUERO: "TRUST_MINGUERO",
  ALLY: "TRUST_ALLY",
  MITA: "TRUST_MITA"
});

function decodeWireText(raw) {
  if (raw === null || raw === undefined) return "";
  if (typeof raw === "string") return raw.trim();
  if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {
    return Buffer.from(raw).toString("utf-8").trim();
  }
  return "";
}

export function normalizeInfoHashHex(raw) {
  if (!raw) return "";
  if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {
    return raw.length === 20 ? Buffer.from(raw).toString("hex").toLowerCase() : "";
  }
  const clean = String(raw).trim().toLowerCase();
  return INFOHASH_HEX_REGEX.test(clean) ? clean : "";
}

export function normalizeNanoAddress(raw) {
  const str = decodeWireText(raw);
  if (!str) return "";
  const normalized = str.toLowerCase().replace(/^xrb_/, "nano_");
  return isStrictNanoAddress(normalized) ? normalized : "";
}

export function normalizePgpFingerprint(raw) {
  const str = decodeWireText(raw);
  if (!str) return "";
  const clean = str.replace(/\s+/g, "").toUpperCase();
  return PGP_FINGERPRINT_REGEX.test(clean) ? clean : "";
}

/**
 * Normaliza cualquier peerId (Buffer/Uint8Array de 20B, string 40-hex o string ASCII de 20B)
 * a formato canónico de 40 caracteres hexadecimales en minúsculas.
 */
export function peerIdToHex(peerId) {
  if (!peerId) return "";
  if (Buffer.isBuffer(peerId) || peerId instanceof Uint8Array) {
    return Buffer.from(peerId).toString("hex").toLowerCase();
  }
  if (typeof peerId === "string") {
    const clean = peerId.trim();
    if (!clean) return "";
    if (PEER_ID_HEX_REGEX.test(clean)) return clean.toLowerCase();
    if (clean.length === 20) {
      return Buffer.from(clean, "utf-8").toString("hex").toLowerCase();
    }
    return clean.toLowerCase();
  }
  return String(peerId).trim().toLowerCase();
}

/**
 * Resuelve de forma determinista el identificador de un objeto `wire` de WebTorrent
 * y registra cualquier alias provisional (IP / fallback) para migrarlo al llegar el handshake.
 */
export function resolveWirePeerId(wire, fallbackId = "") {
  if (!wire) return peerIdToHex(fallbackId);

  if (!wire._ptqviAliases) {
    wire._ptqviAliases = new Set();
  }

  const canonical = peerIdToHex(wire.peerId || wire._ptqviCanonicalPeerId || "");
  const remoteFallback = wire.remoteAddress
    ? `${String(wire.remoteAddress).trim().toLowerCase()}:${wire.remotePort || 0}`
    : "";
  const cleanFallback = peerIdToHex(fallbackId);

  if (canonical) {
    wire._ptqviCanonicalPeerId = canonical;
    if (remoteFallback && remoteFallback !== canonical) {
      wire._ptqviAliases.add(remoteFallback);
    }
    if (cleanFallback && cleanFallback !== canonical) {
      wire._ptqviAliases.add(cleanFallback);
    }
    return canonical;
  }

  const provisional = remoteFallback || cleanFallback || wire._ptqviFallbackId || "";
  if (provisional) {
    wire._ptqviFallbackId = provisional;
    wire._ptqviAliases.add(provisional);
  }
  return provisional;
}

function decodeJsonBuffer(buf) {
  if (!buf) return null;
  if (typeof buf === "object" && !Buffer.isBuffer(buf) && !(buf instanceof Uint8Array)) {
    return Array.isArray(buf) ? null : buf;
  }
  if (buf.length > MAX_WIRE_MESSAGE_BYTES) {
    return null;
  }
  try {
    const rawStr = Buffer.from(buf).toString("utf-8").trim();
    const startIdx = rawStr.indexOf("{");
    const endIdx = rawStr.lastIndexOf("}");
    if (startIdx === -1 || endIdx <= startIdx) return null;
    const parsed = JSON.parse(rawStr.slice(startIdx, endIdx + 1));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Crea el gestor de registro P2P y la fábrica de extensión BEP-10 para el nodo PTQVI.
 *
 * @param {Object} options
 * @param {() => { wallet?: string, pgpFingerprint?: string, trustState?: string }} options.getNodeIdentity
 * @param {(pgpFingerprint: string) => { trustState: string, mitaRemainingChunks?: number } | null} [options.resolvePeerTrust]
 */
export function createPtqviWireManager({ getNodeIdentity, resolvePeerTrust } = {}) {
  const events = new EventEmitter();
  // Map<infoHash, Map<peerId, PeerSessionRecord>>
  const swarmRegistry = new Map();
  const seenReceiptHashes = new Set();

  function rememberReceiptHash(txHash) {
    if (seenReceiptHashes.has(txHash)) return false;
    if (seenReceiptHashes.size >= MAX_SEEN_RECEIPT_HASHES) {
      const oldest = seenReceiptHashes.values().next().value;
      if (oldest) seenReceiptHashes.delete(oldest);
    }
    seenReceiptHashes.add(txHash);
    return true;
  }

  function ensurePeerRecord(infoHash, peerId) {
    const hash = normalizeInfoHashHex(infoHash);
    const id = peerIdToHex(peerId);
    if (!hash || !id) return null;

    if (!swarmRegistry.has(hash)) {
      swarmRegistry.set(hash, new Map());
    }
    const peersMap = swarmRegistry.get(hash);
    if (!peersMap.has(id)) {
      peersMap.set(id, {
        peerId: id,
        connected: true,
        wallet: "",
        pgpFingerprint: "",
        pgpClaimed: false,
        trustState: TRUST_STATES.ALLY,
        uploadedChunks16KB: 0,
        downloadedChunks16KB: 0,
        unsettledChunks16KB: 0,
        mitaCreditedChunks16KB: 0,
        _mitaPendingFlushChunks: 0,
        lastSeenAt: Date.now()
      });
    }
    return peersMap.get(id);
  }

  /**
   * Fusiona un registro provisional (ej. IP:puerto) hacia el peerId hex definitivo tras handshake.
   */
  function aliasPeerRecord(infoHash, oldPeerId, newPeerId) {
    const hash = normalizeInfoHashHex(infoHash);
    const oldId = peerIdToHex(oldPeerId);
    const newId = peerIdToHex(newPeerId);
    if (!hash || !oldId || !newId || oldId === newId) return;

    const peersMap = swarmRegistry.get(hash);
    if (!peersMap || !peersMap.has(oldId)) return;

    const oldRec = peersMap.get(oldId);
    const targetRec = ensurePeerRecord(hash, newId);
    if (!targetRec) return;

    targetRec.uploadedChunks16KB += oldRec.uploadedChunks16KB || 0;
    targetRec.downloadedChunks16KB += oldRec.downloadedChunks16KB || 0;
    targetRec.unsettledChunks16KB += oldRec.unsettledChunks16KB || 0;
    targetRec.mitaCreditedChunks16KB += oldRec.mitaCreditedChunks16KB || 0;
    targetRec._mitaPendingFlushChunks += oldRec._mitaPendingFlushChunks || 0;
    if (!targetRec.wallet && oldRec.wallet) targetRec.wallet = oldRec.wallet;
    if (!targetRec.pgpFingerprint && oldRec.pgpFingerprint) {
      targetRec.pgpFingerprint = oldRec.pgpFingerprint;
      targetRec.pgpClaimed = true;
    }
    peersMap.delete(oldId);
  }

  /**
   * Sincroniza todos los alias acumulados en un objeto `wire` hacia su peerId canónico.
   */
  function syncWireAliases(infoHash, wire) {
    const hash = normalizeInfoHashHex(infoHash);
    if (!hash || !wire) return "";

    const canonical = resolveWirePeerId(wire);
    if (!canonical || !wire._ptqviAliases || wire._ptqviAliases.size === 0) {
      return canonical;
    }

    for (const oldAlias of Array.from(wire._ptqviAliases)) {
      if (oldAlias && oldAlias !== canonical) {
        aliasPeerRecord(hash, oldAlias, canonical);
        wire._ptqviAliases.delete(oldAlias);
      }
    }
    return canonical;
  }

  function flushPendingMitaCredits(infoHash, record) {
    const hash = normalizeInfoHashHex(infoHash);
    if (!hash || !record || record._mitaPendingFlushChunks <= 0) return;
    const toFlush = record._mitaPendingFlushChunks;
    record._mitaPendingFlushChunks = 0;

    events.emit("mita:progress", {
      infoHash: hash,
      peerId: record.peerId,
      pgpFingerprint: record.pgpFingerprint,
      creditedChunks16KB: toFlush,
      totalMitaChunks16KB: record.mitaCreditedChunks16KB
    });
  }

  function updatePeerIdentity(infoHash, peerId, { wallet, pgpFingerprint } = {}) {
    const hash = normalizeInfoHashHex(infoHash);
    const record = ensurePeerRecord(hash, peerId);
    if (!record) return null;

    const validWallet = normalizeNanoAddress(wallet);
    const validFp = normalizePgpFingerprint(pgpFingerprint);
    let changed = false;

    record.connected = true;

    if (validWallet && record.wallet !== validWallet) {
      record.wallet = validWallet;
      changed = true;
    }

    if (validFp && record.pgpFingerprint !== validFp) {
      record.pgpFingerprint = validFp;
      record.pgpClaimed = true;
      changed = true;
    }

    // Solo la autoridad local PGP determina MINGUERO o MITA; nunca auto-proclamación remota
    const localTrust =
      record.pgpFingerprint && typeof resolvePeerTrust === "function"
        ? resolvePeerTrust(record.pgpFingerprint)
        : null;

    const resolvedState =
      localTrust?.trustState && Object.values(TRUST_STATES).includes(localTrust.trustState)
        ? localTrust.trustState
        : TRUST_STATES.ALLY;

    if (record.trustState !== resolvedState) {
      // Si se descubre tarde que el peer está en MITA, reclasificar deuda acumulada como trabajo de Mita
      if (resolvedState === TRUST_STATES.MITA && record.unsettledChunks16KB > 0) {
        record.mitaCreditedChunks16KB += record.unsettledChunks16KB;
        record._mitaPendingFlushChunks += record.unsettledChunks16KB;
        record.unsettledChunks16KB = 0;
        flushPendingMitaCredits(hash, record);
      }
      record.trustState = resolvedState;
      changed = true;
    }

    record.lastSeenAt = Date.now();

    if (changed) {
      const { _mitaPendingFlushChunks, ...publicSnapshot } = record;
      events.emit("peer:verified", { infoHash: hash, ...publicSnapshot });
    }
    return record;
  }

  /**
   * Contabiliza bloques de 16 KB subidos o descargados y aplica reglas de La Mita.
   */
  function recordChunkTransfer(infoHash, peerId, direction, bytes) {
    const hash = normalizeInfoHashHex(infoHash);
    const numBytes = Number(bytes) || 0;
    if (!hash || numBytes <= 0) return;

    const record = ensurePeerRecord(hash, peerId);
    if (!record) return;

    const chunks = numBytes / WIRE_CHUNK_BYTES;
    record.connected = true;
    record.lastSeenAt = Date.now();

    if (direction === "upload") {
      record.uploadedChunks16KB += chunks;
    } else if (direction === "download") {
      record.downloadedChunks16KB += chunks;

      // Si el peer que nos sirve está en Mita, acredita trabajo sin acumular deuda XNO
      if (record.trustState === TRUST_STATES.MITA) {
        record.mitaCreditedChunks16KB += chunks;
        record._mitaPendingFlushChunks += chunks;

        if (record._mitaPendingFlushChunks >= MITA_FLUSH_THRESHOLD_CHUNKS) {
          flushPendingMitaCredits(hash, record);
        }
      } else {
        // Se acumula incluso si el WALLET_ANNOUNCE llega milisegundos después
        record.unsettledChunks16KB += chunks;
      }
    }
  }

  /**
   * Marca un peer como desconectado y lo limpia si no tiene deuda pendiente por liquidar.
   */
  function markPeerDisconnected(infoHash, peerId) {
    const hash = normalizeInfoHashHex(infoHash);
    const id = peerIdToHex(peerId);
    const peersMap = swarmRegistry.get(hash);
    if (!peersMap || !peersMap.has(id)) return;

    const record = peersMap.get(id);
    flushPendingMitaCredits(hash, record);
    record.connected = false;
    record.lastSeenAt = Date.now();

    if ((Number(record.unsettledChunks16KB) || 0) <= 0) {
      peersMap.delete(id);
    }
    if (peersMap.size === 0) {
      swarmRegistry.delete(hash);
    }
  }

  function clearSwarm(infoHash) {
    const hash = normalizeInfoHashHex(infoHash);
    if (!hash) return false;
    return swarmRegistry.delete(hash);
  }

  /**
   * Fábrica de extensión BEP-10 compatible con `wire.use(Extension)` en WebTorrent.
   */
  function PtqviNanoWireExtension(wire) {
    this.wire = wire;
    this._infoHash = normalizeInfoHashHex(wire?.torrent?.infoHash);
    resolveWirePeerId(wire);

    const extPayload = this.onHandshakeExtend();
    if (wire.extendedHandshake) {
      Object.assign(wire.extendedHandshake, extPayload);
    }

    if (typeof wire.once === "function") {
      wire.once("close", () => {
        const hash = this._resolveHash();
        const pid = this._resolvePeerId();
        if (hash && pid) {
          markPeerDisconnected(hash, pid);
        }
      });
    }
  }

  PtqviNanoWireExtension.prototype.name = EXTENSION_NAME;

  PtqviNanoWireExtension.prototype.onHandshakeExtend = function () {
    const identity = getNodeIdentity?.() || {};
    const localWallet = normalizeNanoAddress(identity.wallet);
    const localFp = normalizePgpFingerprint(identity.pgpFingerprint);

    return {
      nanflix_xno: localWallet || "",
      ptqvi_trust: {
        pgpFingerprint: localFp || "",
        trustState: identity.trustState || TRUST_STATES.MINGUERO
      }
    };
  };

  PtqviNanoWireExtension.prototype._resolveHash = function () {
    return this._infoHash || normalizeInfoHashHex(this.wire?.torrent?.infoHash);
  };

  PtqviNanoWireExtension.prototype._resolvePeerId = function () {
    const hash = this._resolveHash();
    if (hash) {
      return syncWireAliases(hash, this.wire);
    }
    return resolveWirePeerId(this.wire);
  };

  PtqviNanoWireExtension.prototype._announceIdentity = function () {
    if (!this.wire || this.wire.destroyed || typeof this.wire.extended !== "function") return;
    const identity = getNodeIdentity?.() || {};
    const localWallet = normalizeNanoAddress(identity.wallet);
    const localFp = normalizePgpFingerprint(identity.pgpFingerprint);

    if (!localWallet && !localFp) return;

    try {
      const payload = Buffer.from(
        JSON.stringify({
          type: "WALLET_ANNOUNCE",
          wallet: localWallet,
          pgpFingerprint: localFp,
          trustState: identity.trustState || TRUST_STATES.MINGUERO
        }),
        "utf-8"
      );
      this.wire.extended(EXTENSION_NAME, payload);
    } catch {
      // El peer remoto aún no anuncia soporte BEP-10
    }
  };

  PtqviNanoWireExtension.prototype.onHandshake = function (infoHash, peerId) {
    const normalizedHash = normalizeInfoHashHex(infoHash);
    if (normalizedHash) {
      this._infoHash = normalizedHash;
    }

    const hexId = peerIdToHex(peerId);
    if (hexId && this.wire) {
      this.wire._ptqviCanonicalPeerId = hexId;
      const hash = this._resolveHash();
      if (hash) {
        syncWireAliases(hash, this.wire);
        ensurePeerRecord(hash, hexId);
      }
    }
  };

  PtqviNanoWireExtension.prototype.onExtendedHandshake = function (handshake) {
    const hash = this._resolveHash();
    const peerId = this._resolvePeerId();

    if (hash && peerId && handshake && typeof handshake === "object") {
      const remoteWallet = handshake.nanflix_xno ?? handshake.wallet;
      const remoteTrust =
        handshake.ptqvi_trust && typeof handshake.ptqvi_trust === "object"
          ? handshake.ptqvi_trust
          : {};
      updatePeerIdentity(hash, peerId, {
        wallet: remoteWallet,
        pgpFingerprint: remoteTrust.pgpFingerprint
      });
    }

    this._announceIdentity();
  };

  PtqviNanoWireExtension.prototype.onMessage = function (buf) {
    const msg = decodeJsonBuffer(buf);
    if (!msg) return;

    const hash = this._resolveHash();
    const peerId = this._resolvePeerId();

    if ((msg.type === "WALLET_ANNOUNCE" || msg.wallet) && hash && peerId) {
      updatePeerIdentity(hash, peerId, {
        wallet: msg.wallet,
        pgpFingerprint: msg.pgpFingerprint
      });
    } else if (msg.type === "NANO_PAYMENT_RECEIPT" && hash && peerId) {
      const txHash = decodeWireText(msg.txHash).toUpperCase();
      const amountXno = Number(msg.amountXno);
      const recipientWallet = normalizeNanoAddress(msg.destinatario ?? msg.recipientWallet);

      if (
        NANO_TX_HASH_REGEX.test(txHash) &&
        Number.isFinite(amountXno) &&
        amountXno > 0 &&
        rememberReceiptHash(txHash)
      ) {
        events.emit("payment:receipt", {
          infoHash: hash,
          peerId,
          txHash,
          amountXno,
          recipientWallet
        });
      }
    }
  };

  return {
    Extension: PtqviNanoWireExtension,
    events,
    swarmRegistry,
    aliasPeerRecord,
    syncWireAliases,
    updatePeerIdentity,
    recordChunkTransfer,
    markPeerDisconnected,
    clearSwarm,
    getSwarmSnapshot(infoHash) {
      const hash = normalizeInfoHashHex(infoHash);
      const map = swarmRegistry.get(hash);
      if (!map) return [];
      for (const [id, rec] of map.entries()) {
        if (!rec.connected && (Number(rec.unsettledChunks16KB) || 0) <= 0) {
          map.delete(id);
        }
      }
      return Array.from(map.values()).map(
        ({ _mitaPendingFlushChunks, ...publicRecord }) => publicRecord
      );
    }
  };
}
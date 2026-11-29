/* ========================================================================
   PTQVI NODE — EXTENSIÓN WIRE BEP-10 (NANO XNO + REPUTACIÓN PGP)
   ubicacion: src/p2p/wire-handshake.js
   ======================================================================== */

import { EventEmitter } from "node:events";
import { isStrictNanoAddress } from "../nano/wallet.js";

export const EXTENSION_NAME = "nanflix_xno_wire";
export const WIRE_CHUNK_BYTES = 16384; // 16 KB estándar Wire
const MAX_WIRE_MESSAGE_BYTES = 4096;

const PGP_FINGERPRINT_REGEX = /^[0-9A-F]{16,40}$/i;

export const TRUST_STATES = Object.freeze({
  MINGUERO: "TRUST_MINGUERO",
  ALLY: "TRUST_ALLY",
  MITA: "TRUST_MITA"
});

export function normalizeNanoAddress(raw) {
  if (!raw) return "";
  const str =
    typeof raw === "string"
      ? raw.trim()
      : Buffer.from(raw).toString("utf-8").trim();
  const normalized = str.toLowerCase().replace(/^xrb_/, "nano_");
  return isStrictNanoAddress(normalized) ? normalized : "";
}

export function normalizePgpFingerprint(raw) {
  if (!raw) return "";
  const clean = String(raw).replace(/\s+/g, "").toUpperCase();
  return PGP_FINGERPRINT_REGEX.test(clean) ? clean : "";
}

export function peerIdToHex(peerId) {
  if (!peerId) return "";
  if (typeof peerId === "string") return peerId.trim();
  if (Buffer.isBuffer(peerId) || peerId instanceof Uint8Array) {
    return Buffer.from(peerId).toString("hex");
  }
  return String(peerId);
}

function decodeJsonBuffer(buf) {
  if (!buf) return null;
  if (typeof buf === "object" && !Buffer.isBuffer(buf) && !(buf instanceof Uint8Array)) {
    return buf;
  }
  if (buf.length > MAX_WIRE_MESSAGE_BYTES) {
    return null;
  }
  try {
    const rawStr = Buffer.from(buf).toString("utf-8");
    const match = rawStr.match(/\{[\s\S]*\}/);
    return match ? JSON.parse(match[0]) : null;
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

  function ensurePeerRecord(infoHash, peerId) {
    const hash = String(infoHash || "").trim().toLowerCase();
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
        trustState: TRUST_STATES.ALLY,
        uploadedChunks16KB: 0,
        downloadedChunks16KB: 0,
        unsettledChunks16KB: 0,
        mitaCreditedChunks16KB: 0,
        lastSeenAt: Date.now()
      });
    }
    return peersMap.get(id);
  }

  function updatePeerIdentity(infoHash, peerId, { wallet, pgpFingerprint } = {}) {
    const record = ensurePeerRecord(infoHash, peerId);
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
      record.trustState = resolvedState;
      changed = true;
    }

    record.lastSeenAt = Date.now();

    if (changed) {
      events.emit("peer:verified", { infoHash: String(infoHash).toLowerCase(), ...record });
    }
    return record;
  }

  /**
   * Contabiliza bloques de 16 KB subidos o descargados y aplica reglas de La Mita.
   */
  function recordChunkTransfer(infoHash, peerId, direction, bytes) {
    const numBytes = Number(bytes) || 0;
    if (numBytes <= 0) return;

    const record = ensurePeerRecord(infoHash, peerId);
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
        events.emit("mita:progress", {
          infoHash: String(infoHash).toLowerCase(),
          peerId: record.peerId,
          pgpFingerprint: record.pgpFingerprint,
          creditedChunks16KB: chunks,
          totalMitaChunks16KB: record.mitaCreditedChunks16KB
        });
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
    const hash = String(infoHash || "").trim().toLowerCase();
    const id = peerIdToHex(peerId);
    const peersMap = swarmRegistry.get(hash);
    if (!peersMap || !peersMap.has(id)) return;

    const record = peersMap.get(id);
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
    const hash = String(infoHash || "").trim().toLowerCase();
    if (!hash) return false;
    return swarmRegistry.delete(hash);
  }

  /**
   * Fábrica de extensión BEP-10 compatible con `wire.use(Extension)` en WebTorrent.
   */
  function PtqviNanoWireExtension(wire) {
    this.wire = wire;
    const identity = getNodeIdentity?.() || {};
    const localWallet = normalizeNanoAddress(identity.wallet);
    const localFp = normalizePgpFingerprint(identity.pgpFingerprint);

    if (wire.extendedHandshake) {
      wire.extendedHandshake.nanflix_xno = localWallet || "";
      wire.extendedHandshake.ptqvi_trust = {
        pgpFingerprint: localFp || "",
        trustState: identity.trustState || TRUST_STATES.MINGUERO
      };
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

  PtqviNanoWireExtension.prototype._resolveHash = function () {
    return String(this._infoHash || this.wire?.torrent?.infoHash || "").toLowerCase();
  };

  PtqviNanoWireExtension.prototype._resolvePeerId = function () {
    return this.wire?.peerId || this._peerId || this.wire?.remoteAddress || "";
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
    this._infoHash = infoHash;
    if (peerId) this._peerId = peerId;
  };

  PtqviNanoWireExtension.prototype.onExtendedHandshake = function (handshake) {
    const hash = this._resolveHash();
    const peerId = this._resolvePeerId();

    if (hash && peerId && handshake) {
      const remoteWallet = handshake.nanflix_xno || handshake.wallet;
      const remoteTrust = handshake.ptqvi_trust || {};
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
    } else if (msg.type === "NANO_PAYMENT_RECEIPT") {
      events.emit("payment:receipt", {
        infoHash: hash,
        peerId: peerIdToHex(peerId),
        txHash: String(msg.txHash || "").trim(),
        amountXno: Number(msg.amountXno) || 0,
        recipientWallet: normalizeNanoAddress(msg.destinatario || msg.recipientWallet || "")
      });
    }
  };

  return {
    Extension: PtqviNanoWireExtension,
    events,
    swarmRegistry,
    updatePeerIdentity,
    recordChunkTransfer,
    markPeerDisconnected,
    clearSwarm,
    getSwarmSnapshot(infoHash) {
      const map = swarmRegistry.get(String(infoHash || "").toLowerCase());
      if (!map) return [];
      // Purgar al consultar snapshots los peers desconectados sin deuda pendiente
      for (const [id, rec] of map.entries()) {
        if (!rec.connected && (Number(rec.unsettledChunks16KB) || 0) <= 0) {
          map.delete(id);
        }
      }
      return Array.from(map.values());
    }
  };
}
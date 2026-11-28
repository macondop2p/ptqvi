/* ========================================================================
   PTQVI NODE — MOTOR DE LIQUIDACIÓN Y RECIBOS WIRE NANO (XNO)
   ubicacion: src/p2p/wire-payment.js
   ======================================================================== */

import { EventEmitter } from "node:events";
import {
  EXTENSION_NAME,
  TRUST_STATES,
  normalizeNanoAddress
} from "./wire-handshake.js";

const MIN_CHAIN_UNIT_XNO = 0.000001; // 1 microXNO mínimo operable on-chain

function roundExactXno(val, decimals = 10) {
  const num = Number(val);
  return Number.isFinite(num) ? Number(num.toFixed(decimals)) : 0;
}

function roundChainXno(val) {
  return roundExactXno(val, 6);
}

/**
 * Crea el gestor de liquidaciones P2P y verificación de recibos Wire para PTQVI.
 *
 * @param {Object} options
 * @param {Object} options.wireManager - Instancia devuelta por createPtqviWireManager()
 * @param {Object} [options.config] - Configuración p2p/nano de config/default.json
 * @param {(recipients: Array<{ role: string, address: string, amountXno: number, peerId?: string }>) => Promise<Array<{ address: string, txHash: string, amountXno: number }>>} [options.executeOnChainBatch]
 * @param {(txHash: string, expectedRecipient: string) => Promise<{ verified: boolean, amountXno: number }>} [options.verifyOnChainReceipt]
 */
export function createPtqviPaymentEngine({
  wireManager,
  config = {},
  executeOnChainBatch = null,
  verifyOnChainReceipt = null
} = {}) {
  const events = new EventEmitter();
  const seenReceiptHashes = new Set();

  // Map<infoHash, { creatorWallet?: string, pricePerChunkXno?: number, isCommunityFree?: boolean }>
  const torrentPolicies = new Map();

  const defaultRatePerChunk = Number(config?.p2p?.pricePerPieceXno) || 0.0000000001;
  const theaterWallet = normalizeNanoAddress(config?.nano?.theaterWallet || "");

  let settlementTimer = null;
  let settlementInFlight = false;

  /**
   * Registra la política económica firmada de un torrent (creador, tarifa por 16 KB, licencia libre).
   */
  function setTorrentEconomicPolicy(infoHash, policy = {}) {
    const hash = String(infoHash || "").trim().toLowerCase();
    if (!hash) return;

    const creatorWallet = normalizeNanoAddress(policy.creatorWallet || "");
    const pricePerChunkXno = Number(policy.pricePerChunkXno) > 0
      ? Number(policy.pricePerChunkXno)
      : defaultRatePerChunk;

    torrentPolicies.set(hash, {
      creatorWallet,
      pricePerChunkXno,
      isCommunityFree: Boolean(policy.isCommunityFree || !creatorWallet)
    });
  }

  /**
   * Procesa y audita un recibo de pago recibido por Wire BEP-10.
   * Nunca acredita saldo sin verificar el txHash contra el nodo Nano RPC.
   */
  async function handleIncomingPaymentReceipt({
    infoHash,
    peerId,
    txHash,
    amountXno,
    recipientWallet
  }) {
    const cleanHash = String(txHash || "").trim().toUpperCase();
    const claimedAmount = roundChainXno(amountXno);
    const targetWallet = normalizeNanoAddress(recipientWallet);

    if (!cleanHash || claimedAmount < MIN_CHAIN_UNIT_XNO) return null;
    if (seenReceiptHashes.has(cleanHash)) return null;

    if (typeof verifyOnChainReceipt !== "function") {
      events.emit("receipt:unverified", {
        infoHash,
        peerId,
        txHash: cleanHash,
        claimedAmountXno: claimedAmount
      });
      return null;
    }

    try {
      const check = await verifyOnChainReceipt(cleanHash, targetWallet);
      if (!check?.verified || roundChainXno(check.amountXno) < MIN_CHAIN_UNIT_XNO) {
        events.emit("receipt:rejected", {
          infoHash,
          peerId,
          txHash: cleanHash,
          reason: "ONCHAIN_MISMATCH"
        });
        return null;
      }

      seenReceiptHashes.add(cleanHash);
      const verifiedAmount = roundChainXno(check.amountXno);
      const receiptEvent = {
        infoHash: String(infoHash || "").toLowerCase(),
        peerId,
        txHash: cleanHash,
        recipientWallet: targetWallet,
        amountXno: verifiedAmount,
        verifiedAt: new Date().toISOString()
      };

      events.emit("receipt:verified", receiptEvent);
      return receiptEvent;
    } catch (err) {
      events.emit("receipt:error", { txHash: cleanHash, error: err.message });
      return null;
    }
  }

  /**
   * Envía un recibo NANO_PAYMENT_RECEIPT por BEP-10 al peer beneficiario conectado.
   */
  function notifyPeerWireReceipt(wire, { infoHash, txHash, amountXno, recipientWallet }) {
    if (!wire || wire.destroyed || typeof wire.extended !== "function") return false;
    try {
      const payload = Buffer.from(
        JSON.stringify({
          type: "NANO_PAYMENT_RECEIPT",
          infoHash,
          txHash,
          amountXno,
          destinatario: recipientWallet
        }),
        "utf-8"
      );
      wire.extended(EXTENSION_NAME, payload);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Calcula y liquida los bloques de 16 KB descargados por este nodo PTQVI.
   * - Excluye peers en estado TRUST_MITA (su trabajo redime deuda, sin pago XNO).
   * - Aplica reparto 60/30/10 (o 90/10 en bobinas COMMUNITY_FREE).
   */
  async function settlePendingChunks() {
    if (settlementInFlight || !wireManager?.swarmRegistry) return [];
    if (typeof executeOnChainBatch !== "function") return [];

    settlementInFlight = true;
    const completedTxs = [];

    try {
      for (const [infoHash, peersMap] of wireManager.swarmRegistry.entries()) {
        const policy = torrentPolicies.get(infoHash) || {
          creatorWallet: "",
          pricePerChunkXno: defaultRatePerChunk,
          isCommunityFree: true
        };

        // Filtrar peers elegibles: con wallet válida, bloques sin liquidar y NO en Mita
        const eligiblePeers = [];
        let totalUnsettledChunks = 0;

        for (const peer of peersMap.values()) {
          if (
            peer.trustState !== TRUST_STATES.MITA &&
            peer.wallet &&
            peer.unsettledChunks16KB > 0
          ) {
            eligiblePeers.push(peer);
            totalUnsettledChunks += peer.unsettledChunks16KB;
          }
        }

        if (totalUnsettledChunks <= 0) continue;

        const grossXno = roundExactXno(totalUnsettledChunks * policy.pricePerChunkXno, 10);
        const amountToSettle = roundChainXno(grossXno);
        if (amountToSettle < MIN_CHAIN_UNIT_XNO) continue;

        // Reparto según licencia (60/30/10 con creador vs 90/10 libre comunitario)
        const hasCreator = !policy.isCommunityFree && Boolean(policy.creatorWallet);
        const split = hasCreator
          ? { creator: 0.6, seeders: 0.3, theater: 0.1 }
          : { creator: 0.0, seeders: 0.9, theater: 0.1 };

        const recipients = [];
        let creatorShare = roundChainXno(amountToSettle * split.creator);
        const seedersPool = roundChainXno(amountToSettle * split.seeders);
        const theaterShare = roundChainXno(amountToSettle * split.theater);

        // Reparto proporcional a los bloques de 16 KB servidos por cada seeder (Mingueros/Aliados)
        if (seedersPool >= MIN_CHAIN_UNIT_XNO && eligiblePeers.length > 0) {
          let distributedSeeders = 0;
          for (const peer of eligiblePeers) {
            const weight = peer.unsettledChunks16KB / totalUnsettledChunks;
            const peerShare = roundChainXno(seedersPool * weight);
            if (peerShare >= MIN_CHAIN_UNIT_XNO) {
              recipients.push({
                role: peer.trustState === TRUST_STATES.MINGUERO ? "MINGUERO" : "SEEDER",
                peerId: peer.peerId,
                address: peer.wallet,
                amountXno: peerShare
              });
              distributedSeeders = roundChainXno(distributedSeeders + peerShare);
            }
          }
          const dust = roundChainXno(seedersPool - distributedSeeders);
          if (dust > 0 && hasCreator) {
            creatorShare = roundChainXno(creatorShare + dust);
          }
        }

        if (hasCreator && creatorShare >= MIN_CHAIN_UNIT_XNO) {
          recipients.unshift({
            role: "CREATOR",
            address: policy.creatorWallet,
            amountXno: creatorShare
          });
        }

        if (theaterWallet && theaterShare >= MIN_CHAIN_UNIT_XNO) {
          recipients.push({
            role: "THEATER",
            address: theaterWallet,
            amountXno: theaterShare
          });
        }

        if (recipients.length === 0) continue;

        const batchResult = await executeOnChainBatch(recipients);
        if (Array.isArray(batchResult) && batchResult.length > 0) {
          // Descontar los bloques ya liquidados de cada peer
          for (const peer of eligiblePeers) {
            peer.unsettledChunks16KB = 0;
          }
          for (const tx of batchResult) {
            completedTxs.push({ infoHash, ...tx });
            events.emit("payout:settled", { infoHash, ...tx });
          }
        }
      }
    } finally {
      settlementInFlight = false;
    }

    return completedTxs;
  }

  // Suscribirse automáticamente a recibos entrantes desde wire-handshake.js
  if (wireManager?.events) {
    wireManager.events.on("payment:receipt", (receipt) => {
      handleIncomingPaymentReceipt(receipt);
    });
  }

  function startAutoSettlement(intervalMs = Number(config?.nano?.settlementIntervalMs) || 30000) {
    stopAutoSettlement();
    settlementTimer = setInterval(() => {
      settlePendingChunks().catch((err) => {
        events.emit("payout:error", { error: err.message });
      });
    }, intervalMs);
  }

  function stopAutoSettlement() {
    if (settlementTimer) {
      clearInterval(settlementTimer);
      settlementTimer = null;
    }
  }

  return {
    events,
    setTorrentEconomicPolicy,
    handleIncomingPaymentReceipt,
    notifyPeerWireReceipt,
    settlePendingChunks,
    startAutoSettlement,
    stopAutoSettlement
  };
}
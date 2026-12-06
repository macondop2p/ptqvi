/* ========================================================================
   PTQVI NODE — SUITE DE PRUEBAS DE INTEGRACIÓN NANO XNO, BEP-10 Y UI
   ubicacion: test/nano-integration.test.js
   ejecucion: node --test test/nano-integration.test.js
   ======================================================================== */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import * as nanocurrency from "nanocurrency";

import {
  normalizeNanoAddress,
  isStrictNanoAddress,
  deriveNanoAccount,
  initNodeWallet,
  resolveNodeWalletAddress,
  buildNanflixMagnetURI
} from "../src/nano/wallet.js";

import {
  xnoToRawBigInt,
  rawToXnoNumber,
  saveEncryptedKeystore,
  loadNodeSeed,
  createPtqviNanoBridge
} from "../src/nano/recep-envios.js";

import {
  TRUST_STATES,
  WIRE_CHUNK_BYTES,
  createPtqviWireManager
} from "../src/p2p/wire-handshake.js";

import { createPtqviPaymentEngine } from "../src/p2p/wire-payment.js";

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ptqvi-nano-test-"));
}

test("1. wallet.js — Validación estricta Blake2b, derivación, keystore y Magnet URI", async () => {
  const tmpDir = createTempDir();
  const keystorePath = path.join(tmpDir, "nano-keystore.json");
  const pass = "ClaveSuperSecretaPTQVI2026";

  try {
    // 1.1 Inicializar wallet cifrada en disco
    const walletA = await initNodeWallet({ keystorePath, passphrase: pass });
    assert.equal(isStrictNanoAddress(walletA.address), true);
    assert.equal("seed" in walletA, false); const walletMem = await initNodeWallet(); assert.equal(walletMem.seed.length, 64);

    // 1.2 Rechazar mayúsculas (no canónico) y checksums alterados
    assert.equal(isStrictNanoAddress(walletA.address.toUpperCase()), false);
    const tampered = walletA.address.slice(0, -1) + (walletA.address.endsWith("1") ? "3" : "1");
    assert.equal(isStrictNanoAddress(tampered), false);

    // 1.3 Normalización de prefijo legado xrb_
    const legacyXrb = walletA.address.replace(/^nano_/, "xrb_").toUpperCase();
    assert.equal(normalizeNanoAddress(legacyXrb), walletA.address);

    // 1.4 Validar índice de derivación inválido
    assert.throws(() => deriveNanoAccount("0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF", -1), /Índice de derivación/);
    assert.throws(() => deriveNanoAccount("0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF", 1.5), /Índice de derivación/);

    // 1.5 Priorizar keystore frente a configWallet discrepante
    const walletB = deriveNanoAccount("0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF", 1);
    const resolved = resolveNodeWalletAddress({
      configWallet: walletB.address,
      keystorePath,
      passphrase: pass,
      accountIndex: 0
    });
    assert.equal(resolved, walletA.address);

    // 1.6 Magnet URI con creator_wallet y trackers deduplicados
    const infoHash = "a".repeat(40);
    const magnet = buildNanflixMagnetURI({
      infoHash,
      name: "Bobina Prueba",
      creatorWallet: legacyXrb,
      trackers: ["ws://127.0.0.1:8000", "ws://127.0.0.1:8000", "wss://tracker.openwebtorrent.com"]
    });
    assert.match(magnet, new RegExp(`^magnet:\\?xt=urn:btih:${infoHash}`));
    assert.equal(magnet.includes(`creator_wallet=${walletA.address}`), true);
    assert.equal((magnet.match(/tr=ws%3A%2F%2F127\.0\.0\.1%3A8000/g) || []).length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("2. recep-envios.js — Conversión RAW BigInt, Keystore atómico + BOM y RPC Nano (Pocket / Send)", async () => {
  const tmpDir = createTempDir();
  const seedHex = (await nanocurrency.generateSeed()).toUpperCase();
  const nodeAcc = deriveNanoAccount(seedHex, 0);
  const recipientAcc = deriveNanoAccount(seedHex, 1);
  const pass = "PassphraseNodoPTQVI#99";

  // Estado simulado del nodo RPC Nano en memoria
  const rpcState = {
    opened: false,
    frontier: "0".repeat(64),
    balanceRaw: 0n,
    simulateTransientError: false,
    processedBlocks: [],
    receivableBlocks: {
      ["B".repeat(64)]: { amount: xnoToRawBigInt("1.5").toString() }
    }
  };

  const mockRpcServer = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body || "{}");
    res.setHeader("Content-Type", "application/json"); res.setHeader("Connection", "close");

    if (rpcState.simulateTransientError && payload.action === "account_info") {
      res.statusCode = 503;
      res.end(JSON.stringify({ error: "Service Unavailable" }));
      return;
    }

    if (payload.action === "account_info") {
      if (!rpcState.opened) {
        res.end(JSON.stringify({ error: "Account not found" }));
        return;
      }
      res.end(
        JSON.stringify({
          frontier: rpcState.frontier,
          balance: rpcState.balanceRaw.toString(),
          representative: nodeAcc.address
        })
      );
      return;
    }

    if (payload.action === "receivable") {
      res.end(JSON.stringify({ blocks: rpcState.receivableBlocks }));
      return;
    }

    if (payload.action === "work_generate") {
      res.end(JSON.stringify({ work: "0000000000000001" }));
      return;
    }

    if (payload.action === "process") {
      const subtype = payload.subtype;
      const fakeHash = (subtype === "open" ? "C" : subtype === "receive" ? "D" : "E").repeat(64);
      rpcState.processedBlocks.push({ subtype, block: payload.block, hash: fakeHash });

      if (subtype === "open" || subtype === "receive") {
        rpcState.opened = true;
        rpcState.frontier = fakeHash;
        rpcState.balanceRaw = BigInt(payload.block.balance);
        delete rpcState.receivableBlocks[payload.block.link];
      } else if (subtype === "send") {
        rpcState.frontier = fakeHash;
        rpcState.balanceRaw = BigInt(payload.block.balance);
      }

      res.end(JSON.stringify({ hash: fakeHash }));
      return;
    }

    if (payload.action === "block_info") {
      res.end(
        JSON.stringify({
          confirmed: "true",
          subtype: "send",
          amount: xnoToRawBigInt("0.25").toString(),
          contents: {
            subtype: "send",
            link_as_account: nodeAcc.address
          }
        })
      );
      return;
    }

    res.statusCode = 400;
    res.end(JSON.stringify({ error: "Acción RPC no soportada en mock" }));
  });

  await new Promise((resolve) => mockRpcServer.listen(0, "127.0.0.1", resolve));
  const rpcPort = mockRpcServer.address().port;

  try {
    // 2.1 Precisión exacta RAW <-> XNO
    assert.equal(xnoToRawBigInt("0.0000000001"), 100000000000000000000n);
    assert.equal(rawToXnoNumber("1500000000000000000000000000000", 6), 1.5);

    // 2.2 Keystore atómico + tolerancia a UTF-8 BOM (aislado de RPCs públicos)
    const bridge = createPtqviNanoBridge({
      dataDir: tmpDir,
      config: {
        nano: {
          rpcUrl: `http://127.0.0.1:${rpcPort}`,
          passphrase: pass,
          disablePublicFallback: true,
          rpcTimeoutMs: 15000,
          localRpcTimeoutMs: 15000
        }
      }
    });

    bridge.events.on("tx:error", (e) => console.error("[DIAG tx:error]", e)); saveEncryptedKeystore(bridge.keystorePath, seedHex, pass);
    const originalJson = fs.readFileSync(bridge.keystorePath, "utf-8");
    fs.writeFileSync(bridge.keystorePath, "\uFEFF" + originalJson, "utf-8");
    assert.equal(loadNodeSeed({ keystorePath: bridge.keystorePath, passphrase: pass }), seedHex);
    assert.throws(
      () => loadNodeSeed({ keystorePath: bridge.keystorePath, passphrase: "WrongPassword123" }),
      /Unsupported state|Keystore corrupto/
    );

    // 2.3 Fallo transitorio RPC NO debe emitir bloque 'open' falso
    rpcState.simulateTransientError = true;
    const failedPocket = await bridge.sweepReceivableBlocks();
    assert.equal(failedPocket, 0);
    assert.equal(rpcState.processedBlocks.length, 0);

    // 2.4 Pocket exitoso con apertura de cuenta ('open') + envío serializado ('send')
    rpcState.simulateTransientError = false;
    const pocketed = await bridge.sweepReceivableBlocks();
    assert.equal(pocketed, 1);
    assert.equal(rpcState.opened, true);
    assert.equal(rpcState.balanceRaw, xnoToRawBigInt("1.5"));

    const sendRes = await bridge.sendNano(recipientAcc.address, 0.25);
    assert.equal(sendRes.address, recipientAcc.address);
    assert.equal(rpcState.balanceRaw, xnoToRawBigInt("1.25"));

    // 2.5 Verificación de recibo on-chain
    const receiptCheck = await bridge.verifyOnChainReceipt("E".repeat(64), nodeAcc.address);
    assert.equal(receiptCheck.verified, true);
    assert.equal(receiptCheck.amountXno, 0.25);
  } finally {
    mockRpcServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("3. wire-handshake.js & wire-payment.js — Anti-spoofing PGP, La Mita, reparto 60/30/10 y fallo parcial", async () => {
  const seed = (await nanocurrency.generateSeed()).toUpperCase();
  const nodeWallet = deriveNanoAccount(seed, 0).address;
  const creatorWallet = deriveNanoAccount(seed, 1).address;
  const theaterWallet = deriveNanoAccount(seed, 2).address;
  const seeder1Wallet = deriveNanoAccount(seed, 3).address;
  const seeder2Wallet = deriveNanoAccount(seed, 4).address;
  const mitaWallet = deriveNanoAccount(seed, 5).address;

  const mitaFp = "111122223333444455556666777788889999AAAA";
  const infoHash = "f".repeat(40);

  const wireManager = createPtqviWireManager({
    getNodeIdentity: () => ({
      wallet: nodeWallet,
      pgpFingerprint: "AAAABBBBCCCCDDDDEEEEFFFF0000111122223333",
      trustState: TRUST_STATES.MINGUERO
    }),
    resolvePeerTrust: (fp) => {
      if (fp === mitaFp) return { trustState: TRUST_STATES.MITA, mitaRemainingChunks: 1000 };
      return null;
    }
  });

  // 3.1 Descarga previa al handshake BEP-10 no se pierde
  wireManager.recordChunkTransfer(infoHash, "peer-1", "download", 10 * WIRE_CHUNK_BYTES);

  // 3.2 Intento de auto-proclamación TRUST_MINGUERO por peer desconocido es degradado a TRUST_ALLY
  const p1 = wireManager.updatePeerIdentity(infoHash, "peer-1", {
    wallet: seeder1Wallet,
    pgpFingerprint: "9999888877776666555544443333222211110000",
    trustState: TRUST_STATES.MINGUERO
  });
  assert.equal(p1.trustState, TRUST_STATES.ALLY);
  assert.equal(p1.unsettledChunks16KB, 10);

  // Segundo seeder aliado con 10 chunks
  wireManager.updatePeerIdentity(infoHash, "peer-2", { wallet: seeder2Wallet });
  wireManager.recordChunkTransfer(infoHash, "peer-2", "download", 10 * WIRE_CHUNK_BYTES);

  // Peer sancionado en La Mita con 50 chunks (no debe cobrar XNO)
  const pMita = wireManager.updatePeerIdentity(infoHash, "peer-mita", {
    wallet: mitaWallet,
    pgpFingerprint: mitaFp
  });
  wireManager.recordChunkTransfer(infoHash, "peer-mita", "download", 50 * WIRE_CHUNK_BYTES);
  assert.equal(pMita.trustState, TRUST_STATES.MITA);
  assert.equal(pMita.unsettledChunks16KB, 0);
  assert.equal(pMita.mitaCreditedChunks16KB, 50);

  // 3.3 Simular fallo parcial en lote (peer-2 falla on-chain, peer-1 y creator tienen éxito)
  const batchCalls = [];
  const paymentEngine = createPtqviPaymentEngine({
    wireManager,
    config: {
      nano: { theaterWallet },
      p2p: { pricePerPieceXno: 0.05 } // 20 chunks * 0.05 = 1.000000 XNO exacto
    },
    executeOnChainBatch: async (recipients) => {
      batchCalls.push(recipients);
      // Simular que el envío a seeder2Wallet falla por RPC
      return recipients
        .filter((r) => r.address !== seeder2Wallet)
        .map((r, idx) => ({
          role: r.role,
          peerId: r.peerId || "",
          address: r.address,
          amountXno: r.amountXno,
          txHash: `${idx}`.repeat(64)
        }));
    },
    verifyOnChainReceipt: async (txHash) => ({
      verified: txHash === "A".repeat(64),
      amountXno: 0.15
    })
  });

  paymentEngine.setTorrentEconomicPolicy(infoHash, {
    creatorWallet,
    pricePerChunkXno: 0.05,
    isCommunityFree: false
  });

  const txs = await paymentEngine.settlePendingChunks();

  // Verificar distribución 60% Creator (0.60), 30% Seeders (0.15 + 0.15), 10% Theater (0.10)
  const lastBatch = batchCalls[0];
  const creatorItem = lastBatch.find((x) => x.role === "CREATOR");
  const theaterItem = lastBatch.find((x) => x.role === "THEATER");
  const s1Item = lastBatch.find((x) => x.peerId === "peer-1");
  const s2Item = lastBatch.find((x) => x.peerId === "peer-2");

  assert.equal(creatorItem.amountXno, 0.6);
  assert.equal(theaterItem.amountXno, 0.1);
  assert.equal(s1Item.amountXno, 0.15);
  assert.equal(s2Item.amountXno, 0.15);

  // Peer-1 liquidado -> 0 chunks pendientes; Peer-2 falló -> conserva sus 10 chunks
  assert.equal(txs.length, 3);
  assert.equal(p1.unsettledChunks16KB, 0);
  const p2Record = wireManager.swarmRegistry.get(infoHash).get("peer-2");
  assert.equal(p2Record.unsettledChunks16KB, 10);

  // 3.4 Recibo BEP-10 entrante con recipientWallet
  const verifiedPromise = new Promise((resolve) =>
    paymentEngine.events.once("receipt:verified", resolve)
  );
  const fakeExt = new wireManager.Extension({ peerId: "peer-1", torrent: { infoHash } });
  fakeExt.onMessage(
    Buffer.from(
      JSON.stringify({
        type: "NANO_PAYMENT_RECEIPT",
        txHash: "A".repeat(64),
        amountXno: 0.15,
        destinatario: nodeWallet
      })
    )
  );
  const verifiedEvt = await verifiedPromise;
  assert.equal(verifiedEvt.recipientWallet, nodeWallet);
  assert.equal(verifiedEvt.amountXno, 0.15);

  // 3.5 Limpieza de política económica y peers desconectados
  assert.equal(paymentEngine.clearTorrentEconomicPolicy(infoHash), true);
  wireManager.markPeerDisconnected(infoHash, "peer-1"); // deuda 0 -> se purga
  wireManager.markPeerDisconnected(infoHash, "peer-2"); // deuda 10 -> se conserva
  const snapshot = wireManager.getSwarmSnapshot(infoHash);
  assert.equal(snapshot.some((p) => p.peerId === "peer-1"), false);
  assert.equal(snapshot.some((p) => p.peerId === "peer-2"), true);
});

test("4. Auditoría estática de UI (UTF-8 sin BOM, CSP sin inline handlers y contratos de API)", () => {
  const modalsPath = path.resolve("ui/components/modals-container.js");
  const peerWalletsPath = path.resolve("ui/components/peerwallets.js");

  for (const filePath of [modalsPath, peerWalletsPath]) {
    const rawBuf = fs.readFileSync(filePath);
    // Verificar ausencia de UTF-8 BOM (0xEF 0xBB 0xBF)
    assert.equal(
      rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf,
      false,
      `${path.basename(filePath)} no debe tener BOM UTF-8`
    );

    const code = rawBuf.toString("utf-8");
    // Cumplimiento CSP estricta (sin onclick= en HTML embebido)
    assert.equal(/\sonclick\s*=/i.test(code), false, `${path.basename(filePath)} contiene onclick inline`);
  }

  const modalsCode = fs.readFileSync(modalsPath, "utf-8");
  assert.equal(modalsCode.includes("/nano/pocket"), true);
  assert.equal(modalsCode.includes("/nano/settle"), true);
  assert.equal(modalsCode.includes('localStorage.setItem("nanflix_seed"'), false);

  const peerWalletsCode = fs.readFileSync(peerWalletsPath, "utf-8");
  assert.equal(peerWalletsCode.includes("uploadedChunks16KB"), true);
  assert.equal(peerWalletsCode.includes("ptqvi:torrent-selected"), true);
});
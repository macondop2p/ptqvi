/* ========================================================================
   PTQVI NODE — SUITE E2E DE FLUJO OPERATIVO Y REFACTORIZACIONES
   ubicacion: test/ptqvi-e2e-flow.test.js
   ejecucion: node --test test/ptqvi-e2e-flow.test.js
   ======================================================================== */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import * as openpgp from "openpgp";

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
  rawToXnoNumber
} from "../src/nano/recep-envios.js";

import {
  selectPieceLength,
  buildTorrentBufferFromFile
} from "../src/p2p/torrent-builder.js";

import {
  createSeederRegistry,
  normalizeInfoHash
} from "../src/p2p/seeder-registry.js";

import {
  createPtqviWireManager,
  TRUST_STATES,
  WIRE_CHUNK_BYTES
} from "../src/p2p/wire-handshake.js";

import { createPtqviPaymentEngine } from "../src/p2p/wire-payment.js";
import { createPtqviTrustVerifier } from "../src/pgp/trust-verifier.js";
import { startPtqviDaemon } from "../src/daemon.js";

const SEED_NODE = "0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF";
const SEED_PAYER = "FEDCBA9876543210FEDCBA9876543210FEDCBA9876543210FEDCBA9876543210";
const SEED_CREATOR = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const SEED_THEATER = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

function makeTempDir(prefix = "ptqvi-e2e-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

async function startMockNanoRpcServer({ validTxHash, expectedAmountRaw, recipientWallet, payerWallet }) {
  let rpcCalls = 0;

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      rpcCalls += 1;
      let payload = {};
      try { payload = JSON.parse(body || "{}"); } catch {}

      res.writeHead(200, { "Content-Type": "application/json" });

      switch (payload.action) {
        case "block_count":
          res.end(JSON.stringify({ count: "48500000", unchecked: "0", cemented: "48500000" }));
          break;

        case "account_info":
          res.end(JSON.stringify({
            frontier: "1".repeat(64),
            balance: "10000000000000000000000000000",
            representative: recipientWallet,
            block_count: "12"
          }));
          break;

        case "block_info": {
          const hash = String(payload.hash || "").toUpperCase();
          if (hash === validTxHash.toUpperCase()) {
            res.end(JSON.stringify({
              block_account: payerWallet,
              amount: expectedAmountRaw,
              balance: "5000000000000000000000000000",
              confirmed: "true",
              subtype: "send",
              contents: {
                type: "state",
                account: payerWallet,
                link_as_account: recipientWallet
              }
            }));
          } else {
            res.end(JSON.stringify({ error: "Block not found" }));
          }
          break;
        }

        case "receivable":
          res.end(JSON.stringify({ blocks: {} }));
          break;

        default:
          res.end(JSON.stringify({ error: `Unsupported mock RPC action: ${payload.action}` }));
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    getCallCount: () => rpcCalls,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

/* ------------------------------------------------------------------------
   1. BILLETERA NANO, KEYSTORE AES-256-GCM, PRECISIÓN RAW Y MAGNET URI
   ------------------------------------------------------------------------ */
test("1. Wallet Nano: validación estricta, keystore sin fuga de semilla y conversión exacta", async () => {
  const tmpDir = makeTempDir("ptqvi-w1-");
  try {
    const nodeAcc = deriveNanoAccount(SEED_NODE, 0);
    const otherAcc = deriveNanoAccount(SEED_PAYER, 0);

    assert.equal(isStrictNanoAddress(nodeAcc.address), true);
    assert.equal(isStrictNanoAddress(nodeAcc.address.toUpperCase()), false);
    assert.equal(normalizeNanoAddress(nodeAcc.address.replace(/^nano_/, "XRB_")), nodeAcc.address);

    const keystorePath = path.join(tmpDir, "nano-keystore.json");
    const initRes = await initNodeWallet({
      keystorePath,
      passphrase: "clave-maestra-ptqvi-2026",
      existingSeedHex: SEED_NODE
    });

    assert.equal(initRes.address, nodeAcc.address);
    assert.equal("seed" in initRes, false, "La semilla no debe exponerse al persistir en keystore");

    const resolved = resolveNodeWalletAddress({
      configWallet: otherAcc.address,
      keystorePath,
      passphrase: "clave-maestra-ptqvi-2026"
    });
    assert.equal(resolved, nodeAcc.address, "Debe priorizar la dirección derivada del keystore");

    assert.equal(xnoToRawBigInt("1e-10"), 100000000000000000000n);
    assert.equal(xnoToRawBigInt("0.00000000001"), 10000000000000000000n);
    assert.equal(rawToXnoNumber("100000000000000000000", 10), 0.0000000001);

    const magnet = buildNanflixMagnetURI({
      infoHash: "a".repeat(40),
      name: "Pelicula Macondo 35MM",
      trackers: ["ws://127.0.0.1:8000"],
      creatorWallet: deriveNanoAccount(SEED_CREATOR, 0).address
    });
    assert.ok(magnet.includes("dn=Pelicula%20Macondo%2035MM"));
    assert.ok(magnet.includes("creator_wallet=nano_"));
  } finally {
    removeTempDir(tmpDir);
  }
});

/* ------------------------------------------------------------------------
   2. BEP-3 TORRENT BUILDER DETERMINISTA Y REGISTRO RESILIENTE EN DISCO
   ------------------------------------------------------------------------ */
test("2. BEP-3 Builder determinista y respaldo automático ante corrupción de registry", async () => {
  const tmpDir = makeTempDir("ptqvi-bep3-");
  try {
    const sampleFile = path.join(tmpDir, "bobina_prueba_FMP4.mp4");
    fs.writeFileSync(sampleFile, Buffer.alloc(96 * 1024, 0x42));

    const pieceLen = selectPieceLength(96 * 1024);
    assert.ok(pieceLen >= 16384);

    const build1 = await buildTorrentBufferFromFile(sampleFile, {
      announceList: [["ws://127.0.0.1:8000"]]
    });
    const build2 = await buildTorrentBufferFromFile(sampleFile, {
      announceList: [["ws://127.0.0.1:8000"]]
    });

    assert.equal(build1.infoHash, build2.infoHash, "El infoHash BEP-3 debe ser determinista");
    assert.equal(normalizeInfoHash(build1.infoHash.toUpperCase()), build1.infoHash);

    const regFile = path.join(tmpDir, "seeding-registry.json");
    fs.writeFileSync(regFile, "{corrupt_json_sin_cierre", "utf8");

    const registry = createSeederRegistry(tmpDir);
    assert.deepEqual(registry.list(), []);

    const backups = fs.readdirSync(tmpDir).filter((f) => f.startsWith("seeding-registry.json.corrupt."));
    assert.equal(backups.length, 1, "Debe respaldar el archivo corrupto antes de regenerarlo");
  } finally {
    removeTempDir(tmpDir);
  }
});

/* ------------------------------------------------------------------------
   3. WIRE BEP-10, CONTABILIDAD 16 KB, LA MITA Y LIQUIDACIÓN 60/30/10
   ------------------------------------------------------------------------ */
test("3. Wire BEP-10 (Uint8Array), contabilidad 16 KB, exclusión La Mita y split 60/30/10", async () => {
  const nodeAcc = deriveNanoAccount(SEED_NODE, 0);
  const peerGoodAcc = deriveNanoAccount(SEED_PAYER, 0);
  const peerMitaAcc = deriveNanoAccount(SEED_CREATOR, 0);
  const theaterAcc = deriveNanoAccount(SEED_THEATER, 0);

  const mitaFp = "1111222233334444555566667777888899990000";
  const infoHash = "c".repeat(40);

  const wireManager = createPtqviWireManager({
    getNodeIdentity: () => ({
      wallet: nodeAcc.address,
      pgpFingerprint: "43EDF890EE3FA07AA14A42033B17E4464CABCFB8",
      trustState: TRUST_STATES.MINGUERO
    }),
    resolvePeerTrust: (fp) =>
      fp === mitaFp
        ? { trustState: TRUST_STATES.MITA, mitaRemainingChunks: 500 }
        : { trustState: TRUST_STATES.MINGUERO, mitaRemainingChunks: 0 }
  });

  let executedBatches = [];
  const paymentEngine = createPtqviPaymentEngine({
    wireManager,
    config: {
      p2p: { pricePerPieceXno: "0.0000000001" },
      nano: { theaterWallet: theaterAcc.address }
    },
    executeOnChainBatch: async (recipients) => {
      executedBatches.push(recipients);
      return recipients.map((r, idx) => ({
        ...r,
        txHash: String(idx + 1).repeat(64)
      }));
    },
    verifyOnChainReceipt: async () => ({ verified: true, amountXno: 0.0001 })
  });

  paymentEngine.setTorrentEconomicPolicy(infoHash, {
    creatorWallet: nodeAcc.address,
    pricePerChunkXno: 0.0000000001
  });

  // Peer Minguero enviando handshake como Uint8Array binario
  const goodWire = {
    peerId: Buffer.from("-WW0109-GOODPEER0001").toString("hex"),
    extended: () => {}
  };
  const goodExt = wireManager.createExtension(infoHash, goodWire);
  goodExt.onExtendedHandshake({ m: { nanflix_xno_wire: 7 } });

  const goodHandshakePayload = new TextEncoder().encode(JSON.stringify({
    type: "WALLET_ANNOUNCE",
    wallet: peerGoodAcc.address,
    pgpFingerprint: "43EDF890EE3FA07AA14A42033B17E4464CABCFB8"
  }));
  goodExt.onMessage(goodHandshakePayload);

  // 200 bloques de 16 KB = 0.00000002 XNO (>= MIN_CHAIN_UNIT_XNO 0.00000001)
  wireManager.recordDownloadedBytes(infoHash, goodWire.peerId, WIRE_CHUNK_BYTES * 200);

  // Peer sancionado en La Mita
  const mitaWire = {
    peerId: Buffer.from("-WW0109-MITAPEER0002").toString("hex"),
    extended: () => {}
  };
  const mitaExt = wireManager.createExtension(infoHash, mitaWire);
  mitaExt.onExtendedHandshake({ m: { nanflix_xno_wire: 8 } });
  mitaExt.onMessage(Buffer.from(JSON.stringify({
    type: "WALLET_ANNOUNCE",
    wallet: peerMitaAcc.address,
    pgpFingerprint: mitaFp
  })));
  wireManager.recordDownloadedBytes(infoHash, mitaWire.peerId, WIRE_CHUNK_BYTES * 500);

  // Deduplicación de recibos entrantes
  const receiptTx = "A".repeat(64);
  const firstVerify = await paymentEngine.handleIncomingPaymentReceipt({
    infoHash,
    peerId: goodWire.peerId,
    txHash: receiptTx,
    amountXno: 0.0001,
    recipientWallet: nodeAcc.address
  });
  const dupVerify = await paymentEngine.handleIncomingPaymentReceipt({
    infoHash,
    peerId: goodWire.peerId,
    txHash: receiptTx,
    amountXno: 0.0001,
    recipientWallet: nodeAcc.address
  });
  assert.ok(firstVerify, "El primer recibo válido debe verificarse");
  assert.equal(dupVerify, null, "Un recibo duplicado no debe acreditarse dos veces");

  // Liquidar bloques pendientes y comprobar exclusión de La Mita + split 60/30/10
  const settled = await paymentEngine.settlePendingChunks();
  assert.ok(settled.length >= 3, "Debe generar pagos para CREATOR (60%), MINGUERO (30%) y THEATER (10%)");
  const paidToMita = settled.find((tx) => tx.address === peerMitaAcc.address);
  assert.equal(paidToMita, undefined, "Un nodo en La Mita no debe recibir pago XNO");
});

/* ------------------------------------------------------------------------
   4. GOBERNANZA PGP, REVOCACIÓN Y REDENCIÓN DE LA MITA (trust-verifier.js)
   ------------------------------------------------------------------------ */
test("4. Gobernanza PGP: aval Minguero con firma obligatoria, revocación y redención La Mita", async () => {
  const tmpDir = makeTempDir("ptqvi-pgp-");
  try {
    const adminKey = await openpgp.generateKey({
      type: "ecc",
      curve: "ed25519",
      userIDs: [{ name: "Admin Macondo", email: "admin@macondo.p2p" }]
    });
    const mingueroKey = await openpgp.generateKey({
      type: "ecc",
      curve: "ed25519",
      userIDs: [{ name: "Minguero Nodo", email: "minguero@macondo.p2p" }]
    });

    const adminFp = adminKey.key.getFingerprint().toUpperCase();
    const verifier = createPtqviTrustVerifier({
      dataDir: tmpDir,
      adminFingerprint: adminFp,
      adminPublicKeyArmored: adminKey.publicKey
    });

    await verifier.registerPublicKey(adminKey.publicKey);
    const regMinguero = await verifier.registerPublicKey(mingueroKey.publicKey);
    const mingueroFp = regMinguero.fingerprint;

    // Aval sin firma PGP debe rechazarse (requireSignature = true por defecto)
    await assert.rejects(
      () => verifier.submitMingueroEndorsement({
        candidateFingerprint: mingueroFp,
        endorserFingerprint: adminFp
      }),
      /firma|signature/i
    );

    // Aval firmado criptográficamente por Admin promueve a TRUST_MINGUERO
    const payloadToSign = JSON.stringify({
      action: "ENDORSE_MINGUERO",
      candidateFingerprint: mingueroFp
    });
    const unsignedMsg = await openpgp.createCleartextMessage({ text: payloadToSign });
    const signedMsg = await openpgp.sign({
      message: unsignedMsg,
      signingKeys: adminKey.privateKey
    });

    const endorseRes = await verifier.submitMingueroEndorsement({
      candidateFingerprint: mingueroFp,
      endorserFingerprint: adminFp,
      signedEndorsementPgp: signedMsg
    });
    assert.equal(endorseRes.promoted, true);
    assert.equal(verifier.resolvePeerTrust(mingueroFp).trustState, TRUST_STATES.MINGUERO);

    // Sentencia de La Mita acotada por infoHash y redención por trabajo de 16 KB
    const scopedHash = "d".repeat(40);
    verifier.assignMitaSentence(mingueroFp, {
      reason: "Bloques corruptos en prueba",
      requiredChunks16KB: 5,
      targetInfoHashes: [scopedHash],
      issuedBy: adminFp
    });

    assert.equal(verifier.resolvePeerTrust(mingueroFp).trustState, TRUST_STATES.MITA);

    // Trabajo en otro infoHash no debe acreditar redención
    const wrongScope = verifier.recordMitaWork(mingueroFp, {
      infoHash: "e".repeat(40),
      chunks16KB: 5
    });
    assert.equal(wrongScope.credited, false);

    // Trabajo en el infoHash sentenciado rehabilita a TRUST_ALLY
    const rightScope = verifier.recordMitaWork(mingueroFp, {
      infoHash: scopedHash,
      chunks16KB: 5
    });
    assert.equal(rightScope.rehabilitated, true);
    assert.equal(verifier.resolvePeerTrust(mingueroFp).trustState, TRUST_STATES.ALLY);
  } finally {
    removeTempDir(tmpDir);
  }
});

/* ------------------------------------------------------------------------
   5. FLUJO COMPLETO DEL DEMONIO (TRACKER + HTTP API + RPC MOCK + ANTI-REPLAY)
   ------------------------------------------------------------------------ */
test("5. Flujo operativo completo del demonio PTQVI: arranque, /api/status, replicación pagada y apagado", async () => {
  const tmpDir = makeTempDir("ptqvi-daemon-");
  const nodeAcc = deriveNanoAccount(SEED_NODE, 0);
  const payerAcc = deriveNanoAccount(SEED_PAYER, 0);
  const validTxHash = "9F86D081884C7D659A2FEAA0C55AD015A3BF4F1B2B0B822CD15D6C15B0F00A08";

  const mockRpc = await startMockNanoRpcServer({
    validTxHash,
    expectedAmountRaw: "100000000000000000000000000", // 0.0001 XNO
    recipientWallet: nodeAcc.address,
    payerWallet: payerAcc.address
  });

  let daemon = null;
  try {
    // 5.1 Verificar guarda contra colisión de puertos (HTTP === Tracker WS)
    const conflictPort = 19955;
    await assert.rejects(
      () => startPtqviDaemon({
        host: "127.0.0.1",
        apiHttpPort: conflictPort,
        trackerWsPort: conflictPort,
        dataDir: tmpDir
      }),
      /puerto|conflict/i
    );

    // 5.2 Arrancar demonio completo en puertos libres
    const trackerPort = 18821;
    const apiPort = 19921;
    const customConfigPath = path.join(tmpDir, "config.json");
    fs.writeFileSync(
      customConfigPath,
      JSON.stringify({
        nodeName: "PTQVI-E2E-TEST",
        network: {
          host: "127.0.0.1",
          trackerWsPort: trackerPort,
          apiHttpPort: apiPort,
          corsAllowedOrigins: ["http://127.0.0.1"]
        },
        storage: {
          dataDir: tmpDir,
          torrentsDir: path.join(tmpDir, "torrents"),
          stateFile: path.join(tmpDir, "node-state.json")
        },
        p2p: {
          wireExtensionName: "nanflix_xno_wire",
          wireChunkBytes: 16384,
          pricePerPieceXno: "0.0000000001",
          bootstrapTrackers: []
        },
        nano: {
          rpcUrl: mockRpc.url,
          nodeWalletAddress: nodeAcc.address,
          autoPocketReceivable: false,
          settlementIntervalMs: 60000
        },
        pgp: {
          adminFingerprint: "43EDF890EE3FA07AA14A42033B17E4464CABCFB8",
          enforceMitaBlock: true
        }
      }),
      "utf8"
    );

    daemon = await startPtqviDaemon({
      configPath: customConfigPath,
      host: "127.0.0.1",
      apiHttpPort: apiPort,
      trackerWsPort: trackerPort,
      dataDir: tmpDir
    });

    const baseUrl = `http://127.0.0.1:${apiPort}`;

    // 5.3 Verificar /api/status y caché RPC paralela
    const statusRes1 = await fetch(`${baseUrl}/api/status`);
    assert.equal(statusRes1.status, 200);
    const statusJson1 = await statusRes1.json();
    assert.equal(statusJson1.ok, true);
    assert.equal(statusJson1.wallet, nodeAcc.address);

    const callsAfterFirstStatus = mockRpc.getCallCount();
    const statusRes2 = await fetch(`${baseUrl}/api/status`);
    assert.equal(statusRes2.status, 200);
    assert.equal(mockRpc.getCallCount(), callsAfterFirstStatus, "Debe servir /api/status desde caché RPC");

    // 5.4 Error de clave PGP inválida debe responder HTTP 400 (no 500)
    const badPgpRes = await fetch(`${baseUrl}/api/trust/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ publicKeyArmored: "TEXTO_NO_ES_PGP" })
    });
    assert.equal(badPgpRes.status, 400);

    // 5.5 Validación previa en /api/torrents/replicate: magnet inválido NO debe consumir el txHash
    const invalidMagnetRes = await fetch(`${baseUrl}/api/torrents/replicate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        magnetURI: "magnet:?xt=urn:btih:INVALIDO",
        title: "BOBINA_INVALIDA",
        payment: {
          txHash: validTxHash,
          payerWallet: payerAcc.address,
          recipientWallet: nodeAcc.address,
          amountXno: 0.0001
        }
      })
    });
    assert.equal(invalidMagnetRes.status, 400);

    // 5.6 Replicación legítima con el mismo txHash debe aprobarse tras validar RPC
    const validMagnet = `magnet:?xt=urn:btih:${"e".repeat(40)}&dn=Sintel_E2E_FMP4.mp4&tr=${encodeURIComponent(`ws://127.0.0.1:${trackerPort}`)}`;
    const replicateRes = await fetch(`${baseUrl}/api/torrents/replicate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        magnetURI: validMagnet,
        title: "SINTEL E2E",
        role: "REEL",
        pricePerChunkXno: 0.0000000001,
        payment: {
          txHash: validTxHash,
          payerWallet: payerAcc.address,
          recipientWallet: nodeAcc.address,
          amountXno: 0.0001
        }
      })
    });
    const replicateBody = await replicateRes.json();
    assert.ok(
      replicateRes.status === 200 || replicateRes.status === 202,
      `Se esperaba 200/202 en replicación válida, recibido ${replicateRes.status}: ${JSON.stringify(replicateBody)}`
    );
    assert.equal(replicateBody.ok, true);

    // 5.7 Intento de replay con el mismo txHash debe ser rechazado (402 / 409)
    const replayRes = await fetch(`${baseUrl}/api/torrents/replicate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        magnetURI: `magnet:?xt=urn:btih:${"f".repeat(40)}&dn=Otro_FMP4.mp4`,
        title: "REPLAY ATTACK",
        payment: {
          txHash: validTxHash,
          payerWallet: payerAcc.address,
          recipientWallet: nodeAcc.address,
          amountXno: 0.0001
        }
      })
    });
    assert.ok(
      replayRes.status === 402 || replayRes.status === 409,
      `El filtro anti-replay debió rechazar txHash repetido (status=${replayRes.status})`
    );
  } finally {
    if (daemon && typeof daemon.stop === "function") {
      await daemon.stop();
    }
    await mockRpc.close();
    removeTempDir(tmpDir);
  }
});



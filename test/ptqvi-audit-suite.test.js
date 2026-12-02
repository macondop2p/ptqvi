/* ========================================================================
   PTQVI NODE — SUITE DE PRUEBAS DE INTEGRACIÓN DE REFACTORIZACIONES
   ubicacion: test/ptqvi-audit-suite.test.js
   ejecucion: node --test test/ptqvi-audit-suite.test.js
   ======================================================================== */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
  rawToXnoNumber,
  saveEncryptedKeystore,
  loadNodeSeed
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
import { startTrackerServer } from "../src/tracker/tracker.js";
import { startPtqviHttpServer } from "../src/api/http-server.js";
import { loadConfig, startPtqviDaemon } from "../src/daemon.js";

const TEST_SEED_1 = "0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF";
const TEST_SEED_2 = "FEDCBA9876543210FEDCBA9876543210FEDCBA9876543210FEDCBA9876543210";
const TEST_SEED_3 = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

function createTempDir(prefix = "ptqvi-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

/* ------------------------------------------------------------------------
   1. BILLETERA NANO, CONVERSIÓN RAW EXACTA Y MAGNET URI (wallet.js / recep-envios.js)
   ------------------------------------------------------------------------ */
test("1. Wallet Nano: validación estricta, keystore AES-256-GCM y Magnet URI", async () => {
  const tmpDir = createTempDir("ptqvi-wallet-");
  try {
    const acc1 = deriveNanoAccount(TEST_SEED_1, 0);
    assert.equal(isStrictNanoAddress(acc1.address), true);
    // Rechaza mayúsculas (evita ataques visuales no canónicos)
    assert.equal(isStrictNanoAddress(acc1.address.toUpperCase()), false);
    assert.equal(normalizeNanoAddress(acc1.address.replace(/^nano_/, "XRB_")), acc1.address);

    // initNodeWallet con keystorePath NO debe filtrar la semilla en el objeto devuelto por defecto
    const keystorePath = path.join(tmpDir, "nano-keystore.json");
    const initRes = await initNodeWallet({
      keystorePath,
      passphrase: "clave-segura-ptqvi-2026",
      existingSeedHex: TEST_SEED_1
    });
    assert.equal(initRes.address, acc1.address);
    assert.equal("seed" in initRes, false, "La semilla no debe exponerse al persistir en keystore");

    // Contraseña compuesta solo de espacios debe ser rechazada
    await assert.rejects(
      () =>
        initNodeWallet({
          keystorePath,
          passphrase: "        ",
          existingSeedHex: TEST_SEED_1
        }),
      /al menos 8 caracteres visibles/i
    );

    // Resolución de dirección activa desde keystore y detección de discrepancia con configWallet
    const resolved = resolveNodeWalletAddress({
      configWallet: deriveNanoAccount(TEST_SEED_2, 0).address,
      keystorePath,
      passphrase: "clave-segura-ptqvi-2026"
    });
    assert.equal(resolved, acc1.address, "Debe priorizar la dirección del keystore sobre configWallet");

    // Conversión exacta XNO <-> RAW sin pérdida de precisión en notación científica
    assert.equal(xnoToRawBigInt("1e-10"), 100000000000000000000n); // 10^20 raw
    assert.equal(xnoToRawBigInt("1.234567890123456789012345678901e-15"), 1234567890123456n);
    assert.equal(rawToXnoNumber("100000000000000000000", 10), 0.0000000001);

    // Magnet URI canónico con espacios codificados como %20 (no '+')
    const infoHash = "a".repeat(40);
    const magnet = buildNanflixMagnetURI({
      infoHash,
      name: "Cien Años de Cine",
      creatorWallet: acc1.address,
      trackers: ["ws://127.0.0.1:8000", "ws://127.0.0.1:8000"]
    });
    assert.ok(magnet.includes("dn=Cien%20A%C3%B1os%20de%20Cine"));
    assert.ok(magnet.includes(`creator_wallet=${acc1.address}`));
    assert.equal((magnet.match(/&tr=/g) || []).length, 1, "Debe deduplicar trackers");
  } finally {
    cleanupTempDir(tmpDir);
  }
});

/* ------------------------------------------------------------------------
   2. CONSTRUCTOR BEP-3 Y PERSISTENCIA EN DISCO (torrent-builder.js / seeder-registry.js)
   ------------------------------------------------------------------------ */
test("2. BEP-3 Torrent Builder determinista y Seeder Registry resiliente", async () => {
  const tmpDir = createTempDir("ptqvi-bep3-");
  try {
    // Crear directorio con nombres sensibles a locale para comprobar ordenamiento por code point
    const movieDir = path.join(tmpDir, "pelicula");
    fs.mkdirSync(movieDir, { recursive: true });
    fs.writeFileSync(path.join(movieDir, "b_escena.mp4"), Buffer.alloc(40000, 0x11));
    fs.writeFileSync(path.join(movieDir, "A_intro.mp4"), Buffer.alloc(30000, 0x22));
    fs.writeFileSync(path.join(movieDir, ".oculto"), "ignorar");

    assert.equal(selectPieceLength(50 * 1024 * 1024), 65536);
    assert.equal(selectPieceLength(3 * 1024 * 1024 * 1024), 1048576);

    const built = await buildTorrentBufferFromFile(movieDir, ["ws://127.0.0.1:8000"]);
    assert.equal(built.fileSize, 70000);
    assert.equal(built.pieceLength, 65536);
    assert.match(built.infoHash, /^[a-f0-9]{40}$/);

    // El mismo directorio debe producir exactamente el mismo infoHash
    const builtAgain = await buildTorrentBufferFromFile(movieDir, ["ws://127.0.0.1:8000"]);
    assert.equal(built.infoHash, builtAgain.infoHash);

    // Persistencia y copia inmutable en seeder-registry.js
    const registry = createSeederRegistry(tmpDir);
    const wallet = deriveNanoAccount(TEST_SEED_1, 0).address;
    const saved = registry.upsert({
      infoHash: built.infoHash,
      name: "Película de Prueba",
      filePath: movieDir,
      creatorWallet: wallet,
      sizeBytes: built.fileSize
    });

    // Mutar el objeto devuelto no debe alterar el estado interno
    saved.name = "MUTADO_EXTERNAMENTE";
    assert.equal(registry.get(built.infoHash).name, "Película de Prueba");
    assert.equal(registry.findByFilePath(movieDir)?.infoHash, built.infoHash);

    // Respaldo automático ante JSON corrupto
    fs.writeFileSync(registry.registryPath, "{ json_corrupto_sin_cierre", "utf-8");
    const reloaded = createSeederRegistry(tmpDir);
    assert.equal(reloaded.listAll().length, 0);
    const corruptBackups = fs
      .readdirSync(tmpDir)
      .filter((f) => f.startsWith("seeding-registry.json.corrupt."));
    assert.equal(corruptBackups.length, 1, "Debe respaldar el archivo corrupto en disco");
  } finally {
    cleanupTempDir(tmpDir);
  }
});

/* ------------------------------------------------------------------------
   3. WIRE BEP-10 Y LIQUIDACIÓN NANO 60/30/10 + MITA (wire-handshake.js / wire-payment.js)
   ------------------------------------------------------------------------ */
test("3. Wire BEP-10 (Uint8Array) y Liquidación 60/30/10 con exclusión de La Mita", async () => {
  const creatorWallet = deriveNanoAccount(TEST_SEED_1, 0).address;
  const seederWallet = deriveNanoAccount(TEST_SEED_2, 0).address;
  const mitaWallet = deriveNanoAccount(TEST_SEED_3, 0).address;
  const theaterWallet = deriveNanoAccount(TEST_SEED_1, 1).address;

  const infoHash = "b".repeat(40);
  const mitaFp = "1111222233334444555566667777888899990000";
  const mitaProgressEvents = [];

  const wireManager = createPtqviWireManager({
    getNodeIdentity: () => ({
      wallet: theaterWallet,
      pgpFingerprint: "43EDF890EE3FA07AA14A42033B17E4464CABCFB8",
      trustState: TRUST_STATES.MINGUERO
    }),
    resolvePeerTrust: (fp) =>
      fp === mitaFp ? { trustState: TRUST_STATES.MITA } : { trustState: TRUST_STATES.ALLY }
  });

  wireManager.events.on("mita:progress", (ev) => mitaProgressEvents.push(ev));

  // Simular wire WebTorrent recibiendo infoHash binario (20 bytes) y handshake con Uint8Array
  const mockWire = {
    peerId: Buffer.from("peer_seeder_01_20byt", "utf-8"),
    extendedHandshake: {},
    extended() {}
  };
  const ext = new wireManager.Extension(mockWire);
  ext.onHandshake(Buffer.from(infoHash, "hex"), mockWire.peerId);
  ext.onExtendedHandshake({
    nanflix_xno: Buffer.from(seederWallet, "utf-8"),
    ptqvi_trust: {
      pgpFingerprint: new Uint8Array(Buffer.from("AABBCCDDEEFF00112233445566778899AABBCCDD", "utf-8"))
    }
  });

  // Seeder sirve 100 bloques de 16 KB (1,638,400 bytes)
  const peerHexId = Buffer.from("peer_seeder_01_20byt", "utf-8").toString("hex");
  wireManager.recordChunkTransfer(infoHash, peerHexId, "download", 100 * WIRE_CHUNK_BYTES);

  // Peer sancionado en La Mita sirve 64 bloques de 16 KB -> acredita trabajo, NO cobra XNO
  wireManager.updatePeerIdentity(infoHash, "peer_mita_hex", {
    wallet: mitaWallet,
    pgpFingerprint: mitaFp
  });
  wireManager.recordChunkTransfer(infoHash, "peer_mita_hex", "download", 64 * WIRE_CHUNK_BYTES);
  assert.equal(mitaProgressEvents.length, 1);
  assert.equal(mitaProgressEvents[0].creditedChunks16KB, 64);

  // Peer desconectado con residuo < 1 chunk (0.5 bloques) debe ser purgado tras liquidación
  wireManager.recordChunkTransfer(infoHash, "peer_dust_hex", "download", WIRE_CHUNK_BYTES / 2);
  wireManager.markPeerDisconnected(infoHash, "peer_dust_hex");

  // Motor de pagos: tarifa 0.000001 XNO por chunk -> 100 chunks = 0.0001 XNO bruto
  // Reparto 60/30/10: Creador 0.00006, Seeder 0.00003, Teatro 0.00001
  const executedBatches = [];
  let verifyCalls = 0;

const paymentEngine = createPtqviPaymentEngine({
    wireManager,
    config: {
      p2p: { pricePerPieceXno: 0.000001 },
      nano: { theaterWallet }
    },
    executeOnChainBatch: async (recipients) => {
      executedBatches.push(recipients);
      return recipients.map((r, idx) => ({
        ...r,
        txHash: String(idx + 1).repeat(64).slice(0, 64)
      }));
    },
    verifyOnChainReceipt: async (txHash) => {
      verifyCalls++;
      await new Promise((r) => setTimeout(r, 15));
      return { verified: true, amountXno: 0.00003, txHash };
    }
  });

  // Registrar política económica de obra con creador (60/30/10)
  paymentEngine.setTorrentEconomicPolicy(infoHash, {
    creatorWallet,
    isCommunityFree: false
  });

  const txs = await paymentEngine.settlePendingChunks();
  assert.equal(txs.length, 3);
  assert.equal(executedBatches[0].find((r) => r.role === "CREATOR").amountXno, 0.00006);
  assert.equal(executedBatches[0].find((r) => r.role === "SEEDER").amountXno, 0.00003);
  assert.equal(executedBatches[0].find((r) => r.role === "THEATER").amountXno, 0.00001);

  // Verificar que el peer con 0.5 chunks fue purgado y el peer de Mita no cobró XNO
  const snapshotAfter = wireManager.getSwarmSnapshot(infoHash);
  assert.equal(snapshotAfter.some((p) => p.peerId === "peer_dust_hex"), false);
  assert.equal(snapshotAfter.find((p) => p.peerId === peerHexId).unsettledChunks16KB, 0);

  // Prueba anti-carrera en verificación concurrente de recibos BEP-10 duplicados
  const dupReceipt = {
    infoHash,
    peerId: peerHexId,
    txHash: "F".repeat(64),
    amountXno: 0.00003,
    recipientWallet: seederWallet
  };
  const [r1, r2] = await Promise.all([
    paymentEngine.handleIncomingPaymentReceipt(dupReceipt),
    paymentEngine.handleIncomingPaymentReceipt(dupReceipt)
  ]);
  assert.equal(verifyCalls, 1, "No debe ejecutar dos llamadas RPC simultáneas para el mismo txHash");
  assert.ok(r1?.verifiedAt || r2?.verifiedAt);
});

/* ------------------------------------------------------------------------
   4. GOBERNANZA PGP, AVALES MINGUEROS Y REDENCIÓN DE LA MITA (trust-verifier.js)
   ------------------------------------------------------------------------ */
test("4. Gobernanza PGP: firma obligatoria en avales y redención de La Mita por scope", async () => {
  const tmpDir = createTempDir("ptqvi-pgp-");
  try {
    // Generar par de claves PGP efímero para un Minguero fundador y un Candidato
    const mingueroKeys = await openpgp.generateKey({
      type: "ecc",
      curve: "ed25519",
      userIDs: [{ name: "Minguero Fundador", email: "minguero@ptqvi.local" }]
    });
    const candidateKeys = await openpgp.generateKey({
      type: "ecc",
      curve: "ed25519",
      userIDs: [{ name: "Aliado Nuevo", email: "aliado@ptqvi.local" }]
    });

    const mingueroKeyObj = await openpgp.readKey({ armoredKey: mingueroKeys.publicKey });
    const candidateKeyObj = await openpgp.readKey({ armoredKey: candidateKeys.publicKey });
    const mingueroFp = mingueroKeyObj.getFingerprint().toUpperCase();
    const candidateFp = candidateKeyObj.getFingerprint().toUpperCase();

    const verifier = createPtqviTrustVerifier({ dataDir: tmpDir, mingueroQuorum: 1 });

    await verifier.registerPublicKey(mingueroKeys.publicKey);
    await verifier.registerPublicKey(candidateKeys.publicKey);

    // Registrar gremio que otorga rango TRUST_MINGUERO al fundador
    verifier.registerMingaGuild({
      guildId: "minga-andina",
      name: "Minga Andina",
      founderFingerprints: [mingueroFp]
    });

    // Intentar aval SIN firma PGP debe fallar tras la refactorización
    await assert.rejects(
      () =>
        verifier.submitMingueroEndorsement({
          candidateFingerprint: candidateFp,
          endorserFingerprint: mingueroFp
        }),
      /Se requiere firma PGP cleartext/i
    );

    // Firmar aval cleartext con la llave privada del Minguero
    const unsignedMsg = await openpgp.createCleartextMessage({
      text: `AVAL PTQVI: Promuevo a ${candidateFp} al gremio minga-andina`
    });
    const signedEndorsementPgp = await openpgp.sign({
      message: unsignedMsg,
      signingKeys: await openpgp.readPrivateKey({ armoredKey: mingueroKeys.privateKey })
    });

    const endorseRes = await verifier.submitMingueroEndorsement({
      candidateFingerprint: candidateFp,
      endorserFingerprint: mingueroFp,
      guildId: "minga-andina",
      signedEndorsementPgp
    });
    assert.equal(endorseRes.promoted, true);
    assert.equal(verifier.resolvePeerTrust(candidateFp).trustState, TRUST_STATES.MINGUERO);

    // Sentencia de La Mita acotada a un infoHash específico
    const targetHash = "c".repeat(40);
    const wrongHash = "d".repeat(40);

    verifier.assignMitaSentence(candidateFp, {
      reason: "LEECHING_REPORTED",
      requiredChunks16KB: 100,
      targetInfoHashes: [targetHash]
    });
    assert.equal(verifier.resolvePeerTrust(candidateFp).trustState, TRUST_STATES.MITA);

    // Trabajo en torrent fuera de scope no debe acreditar redención
    const outOfScope = verifier.recordMitaWork(candidateFp, {
      infoHash: wrongHash,
      chunks16KB: 100
    });
    assert.equal(outOfScope.credited, false);
    assert.equal(outOfScope.reason, "INFOHASH_NOT_IN_MITA_SCOPE");

    // Trabajo en el torrent sancionado rehabilita automáticamente a TRUST_ALLY
    const rehabilitated = verifier.recordMitaWork(candidateFp, {
      infoHash: targetHash,
      chunks16KB: 100
    });
    assert.equal(rehabilitated.credited, true);
    assert.equal(rehabilitated.rehabilitated, true);
    assert.equal(verifier.resolvePeerTrust(candidateFp).trustState, TRUST_STATES.ALLY);

    verifier.flush();
  } finally {
    cleanupTempDir(tmpDir);
  }
});

/* ------------------------------------------------------------------------
   5. TRACKER WEBRTC + HTTP SERVER + GOBERNANZA REST + DAEMON (tracker / api / daemon)
   ------------------------------------------------------------------------ */
test("5. Tracker WebSocket, HTTP API (/api/status) y validaciones de Daemon", async () => {
  const tmpDir = createTempDir("ptqvi-daemon-");
  const configPath = path.join(tmpDir, "config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      nodeName: "PTQVI-TEST-NODE",
      network: { host: "127.0.0.1", apiHttpPort: 0, trackerWsPort: 0 },
      nano: { rawPerChunk16KB: "100000000000000000000" }
    }),
    "utf-8"
  );

  // Validar detección temprana de colisión de puertos en loadConfig()
  assert.throws(
    () => loadConfig({ configPath, apiHttpPort: 9100, trackerWsPort: 9100 }),
    /Conflicto de puertos/i
  );

  // Probar tracker WebSocket aislado en puerto efímero (0)
  const allowedHash = "e".repeat(40);
  const tracker = await startTrackerServer({
    port: 0,
    host: "127.0.0.1",
    allowedInfoHashes: [allowedHash]
  });

  let rpcCallsCount = 0;
  const mockNanoBridge = {
    getActiveWalletAddress: () => deriveNanoAccount(TEST_SEED_1, 0).address,
    callRpc: async (method) => {
      rpcCallsCount++;
      if (method === "block_count") return { count: "1500", unchecked: "2" };
      if (method === "account_info") return { balance: "2500000000000000000000000000000" }; // 2.5 XNO
      return {};
    }
  };

  const trustVerifier = createPtqviTrustVerifier({ dataDir: tmpDir });

  // Levantar servidor HTTP en puerto efímero (19876)
  const testPort = 19876;
  const httpServer = await startPtqviHttpServer({
    config: {
      nodeName: "PTQVI-TEST-NODE",
      network: { host: "127.0.0.1", apiHttpPort: testPort, adminToken: "secreto-test" },
      nano: { rawPerChunk16KB: "100000000000000000000" }
    },
    paths: { absUi: path.resolve("ui") },
    tracker,
    nanoBridge: mockNanoBridge,
    trustVerifier
  });

  try {
    const baseUrl = `http://127.0.0.1:${testPort}`;

    // 1. Verificar /api/status (RPC paralelo, balanceXno=2.5, rawPerChunk16KB y caché 2s)
    const res1 = await fetch(`${baseUrl}/api/status`);
    assert.equal(res1.status, 200);
    const body1 = await res1.json();
    assert.equal(body1.ok, true);
    assert.equal(body1.nodeName, "PTQVI-TEST-NODE");
    assert.equal(body1.nano.connected, true);
    assert.equal(body1.nano.balanceXno, 2.5);
    assert.equal(body1.nano.rawPerChunk16KB, "100000000000000000000");
    assert.equal(rpcCallsCount, 2);

    // Segunda consulta inmediata debe usar la caché RPC de 2s sin disparar más llamadas RPC
    const res2 = await fetch(`${baseUrl}/api/status`);
    assert.equal(res2.status, 200);
    assert.equal(rpcCallsCount, 2, "Debe reutilizar la caché RPC de 2 segundos");

    // 2. Guardia de autorización administrativa en mutaciones POST
    const unauthRes = await fetch(`${baseUrl}/api/trust/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ publicKeyArmored: "invalida" })
    });
    assert.equal(unauthRes.status, 401);

    // 3. Error de dominio PGP con token válido debe mapearse a HTTP 400 (no 500)
    const badPgpRes = await fetch(`${baseUrl}/api/trust/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer secreto-test"
      },
      body: JSON.stringify({ publicKeyArmored: "texto-no-pgp" })
    });
    assert.equal(badPgpRes.status, 400);
    const badPgpJson = await badPgpRes.json();
    assert.equal(badPgpJson.ok, false);
  } finally {
    // Verificar idempotencia de cierre en httpServer y tracker
    await Promise.all([httpServer.stop(), httpServer.stop()]);
    await Promise.all([tracker.stop(), tracker.stop()]);
    cleanupTempDir(tmpDir);
  }
});
/* ========================================================================
   PTQVI NODE — TEST DE ADUANA BEP-10, ALIAS DE PEERID Y SEEDER WIRE GATE
   ubicacion: test/seeder-wire-gate.test.js
   ejecucion: node --test test/seeder-wire-gate.test.js
   ======================================================================== */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as nanocurrency from "nanocurrency";

import {
  createPtqviWireManager,
  peerIdToHex,
  resolveWirePeerId,
  WIRE_CHUNK_BYTES
} from "../src/p2p/wire-handshake.js";
import { createSeederWireGate } from "../src/p2p/seeder-wire-gate.js";
import {
  extractBtihFromMagnet,
  isSubPath,
  normalizeCreatorWallet
} from "../src/p2p/seeder-utils.js";
import { deriveNanoAccount } from "../src/nano/wallet.js";

/**
 * Crea un objeto `wire` simulado compatible con WebTorrent y BEP-10.
 */
function createMockWire({ peerId = null, remoteAddress = "127.0.0.1", remotePort = 54321 } = {}) {
  const wire = new EventEmitter();
  wire.peerId = peerId;
  wire.remoteAddress = remoteAddress;
  wire.remotePort = remotePort;
  wire.type = "webrtc";
  wire.destroyed = false;
  wire.amChoking = false;
  wire.extendedHandshake = {};
  wire.sentExtendedMessages = [];
  wire.servedRequests = 0;
  wire.extensionInstance = null;

  wire.choke = () => {
    wire.amChoking = true;
  };
  wire.unchoke = () => {
    wire.amChoking = false;
  };
  wire.destroy = () => {
    wire.destroyed = true;
    wire.emit("close");
  };
  wire.extended = (extName, payload) => {
    wire.sentExtendedMessages.push({ extName, payload });
  };
  wire._onRequest = () => {
    wire.servedRequests += 1;
    return true;
  };
  wire.use = (ExtensionCtor) => {
    wire.extensionInstance = new ExtensionCtor(wire);
  };

  return wire;
}

describe("Aduana BEP-10, Normalización de peerId y Seeder Wire Gate", () => {
  const TEST_INFOHASH = "f6c50d9a6082dcd1e5e29307369ac8d1deee34c0";
  const VALID_PGP_FP = "43EDF890EE3FA07AA14A42033B17E4464CABCFB8";

  it("1. Normaliza peerId (ASCII 20B, Buffer y hex mayúsculas) a 40-hex minúsculas y fusiona alias provisionales", async () => {
    const ascii20PeerId = "-WW0208-9xK2mP7qL1zR"; // 20 bytes exactos estilo WebTorrent
    const expectedHex40 = Buffer.from(ascii20PeerId, "utf-8").toString("hex").toLowerCase();

    assert.equal(expectedHex40.length, 40);
    assert.equal(peerIdToHex(ascii20PeerId), expectedHex40);
    assert.equal(peerIdToHex(Buffer.from(ascii20PeerId, "utf-8")), expectedHex40);
    assert.equal(peerIdToHex(expectedHex40.toUpperCase()), expectedHex40);

    const seed = await nanocurrency.generateSeed();
    const { address: remoteWallet } = deriveNanoAccount(seed, 0);

    const wireManager = createPtqviWireManager({
      getNodeIdentity: () => ({ wallet: remoteWallet, pgpFingerprint: VALID_PGP_FP })
    });

    // Simular wire antes de conocer su peerId (solo IP:puerto provisional)
    const wire = createMockWire({ peerId: null, remoteAddress: "192.168.1.50", remotePort: 60123 });
    const provisionalId = resolveWirePeerId(wire);
    assert.equal(provisionalId, "192.168.1.50:60123");

    // Registrar tráfico previo bajo el alias provisional
    wireManager.recordChunkTransfer(TEST_INFOHASH, provisionalId, "upload", WIRE_CHUNK_BYTES * 3);

    // Llega el handshake con el peerId real en ASCII de 20 bytes
    wire.peerId = ascii20PeerId;
    const canonicalId = wireManager.syncWireAliases(TEST_INFOHASH, wire);
    assert.equal(canonicalId, expectedHex40);

    wireManager.updatePeerIdentity(TEST_INFOHASH, canonicalId, {
      wallet: remoteWallet,
      pgpFingerprint: VALID_PGP_FP
    });

    const snapshot = wireManager.getSwarmSnapshot(TEST_INFOHASH);
    assert.equal(snapshot.length, 1, "No deben quedar registros duplicados tras fusionar el alias");
    assert.equal(snapshot[0].peerId, expectedHex40);
    assert.equal(snapshot[0].uploadedChunks16KB, 3);
    assert.equal(snapshot[0].wallet, remoteWallet);
  });

  it("2. Mantiene choked al peer sin credenciales y ejecuta unchoke inmediato al recibir BEP-10 válido", async () => {
    const nodeSeed = await nanocurrency.generateSeed();
    const peerSeed = await nanocurrency.generateSeed();
    const nodeWallet = deriveNanoAccount(nodeSeed, 0).address;
    const peerWallet = deriveNanoAccount(peerSeed, 0).address;

    const wireManager = createPtqviWireManager({
      getNodeIdentity: () => ({
        wallet: nodeWallet,
        pgpFingerprint: VALID_PGP_FP
      })
    });

    const logs = [];
    const gate = createSeederWireGate({
      wireManager,
      pushMonitorLog: (level, stage, message, meta) => {
        logs.push({ level, stage, message, meta });
      }
    });

    const torrent = new EventEmitter();
    torrent.infoHash = TEST_INFOHASH;
    torrent.name = "Sintelcodi_FMP4.mp4";
    torrent.wires = [];

    gate.attachWireTracking(torrent);

    const asciiPeerId = "-WW0208-ClientTest01";
    const expectedHex40 = peerIdToHex(asciiPeerId);
    const wire = createMockWire({ peerId: asciiPeerId });
    wire.torrent = torrent;
    torrent.wires.push(wire);
    torrent.emit("wire", wire);

    // Estado inicial: debe estar estrangulado (choked) y bloquear _onRequest
    assert.equal(wire.amChoking, true, "El wire debe arrancar en choke antes de verificar BEP-10");
    wire._onRequest(0, 0, WIRE_CHUNK_BYTES);
    assert.equal(wire.servedRequests, 0, "No debe servir bloques a peers sin handshake BEP-10");

    // Simular handshake BitTorrent + extensión BEP-10 (nanflix_xno_wire) desde nanflix-pwa
    wire.extensionInstance.onHandshake(TEST_INFOHASH, Buffer.from(asciiPeerId, "utf-8"));
    wire.extensionInstance.onExtendedHandshake({
      nanflix_xno: peerWallet,
      ptqvi_trust: {
        pgpFingerprint: VALID_PGP_FP
      }
    });

    // Debe desbloquearse de inmediato sin esperar polling
    assert.equal(wire.amChoking, false, "El wire debe pasar a unchoke tras validar PGP + XNO");
    assert.equal(gate.isPeerAuthorizedForTransfer(TEST_INFOHASH, asciiPeerId), true);

    // Ahora sí permite servir piezas y contabilizar 16 KB bajo el peerId hex-40
    wire._onRequest(0, 0, WIRE_CHUNK_BYTES);
    assert.equal(wire.servedRequests, 1);

    wire.emit("upload", WIRE_CHUNK_BYTES * 4);
    const snapshot = wireManager.getSwarmSnapshot(TEST_INFOHASH);
    assert.equal(snapshot[0].peerId, expectedHex40);
    assert.equal(snapshot[0].uploadedChunks16KB, 4);
    assert.ok(logs.some((l) => l.stage === "WIRE-CONNECT"));

    wire.destroy();
  });

  it("3. Bloquea el unchoke si la huella PGP está sancionada o revocada en trustVerifier", async () => {
    const peerSeed = await nanocurrency.generateSeed();
    const peerWallet = deriveNanoAccount(peerSeed, 0).address;
    const bannedFp = "DEADBEEF00112233445566778899AABBCCDDEEFF";

    const wireManager = createPtqviWireManager({
      getNodeIdentity: () => ({ wallet: peerWallet, pgpFingerprint: VALID_PGP_FP })
    });

    const gate = createSeederWireGate({
      wireManager,
      trustVerifier: {
        isFingerprintBanned: (fp) => fp === bannedFp
      },
      pushMonitorLog: () => {}
    });

    const torrent = new EventEmitter();
    torrent.infoHash = TEST_INFOHASH;
    torrent.wires = [];
    gate.attachWireTracking(torrent);

    const wire = createMockWire({ peerId: "-WW0208-BannedPeer99" });
    wire.torrent = torrent;
    torrent.emit("wire", wire);

    wire.extensionInstance.onHandshake(TEST_INFOHASH, wire.peerId);
    wire.extensionInstance.onExtendedHandshake({
      nanflix_xno: peerWallet,
      ptqvi_trust: { pgpFingerprint: bannedFp }
    });

    assert.equal(wire.amChoking, true, "Un peer con huella PGP revocada debe permanecer choked");
    assert.equal(gate.isPeerAuthorizedForTransfer(TEST_INFOHASH, wire.peerId), false);

    wire.destroy();
  });
it("4. Valida utilidades de seeder-utils.js (Base32 BTIH, creatorWallet y protección isSubPath)", async () => {
    // Conversión Base32 RFC 4648 (32 chars) -> hex-40 bit-exacto
    const base32Hash = "63cq3gtaqlondzpcsmdtngwi2hpo4nga";
    assert.equal(extractBtihFromMagnet(`magnet:?xt=urn:btih:${base32Hash}`), TEST_INFOHASH);

    // Normalización de creatorWallet xrb_ -> nano_
    const seed = await nanocurrency.generateSeed();
    const { address } = deriveNanoAccount(seed, 0);
    const xrbForm = address.replace(/^nano_/, "xrb_");
    assert.equal(normalizeCreatorWallet(xrbForm), address);

    // Protección contra path traversal en borrado de archivos
    assert.equal(isSubPath("C:/ptqvi/data/torrents", "C:/ptqvi/data/torrents/video.mp4"), true);
    assert.equal(isSubPath("C:/ptqvi/data/torrents", "C:/ptqvi/data/torrents"), false);
    assert.equal(isSubPath("C:/ptqvi/data/torrents", "C:/ptqvi/data/nano-keystore.json"), false);
  });  
});
if (typeof globalThis.sessionStorage === "undefined") {
  const _memStore = new Map();
  globalThis.sessionStorage = {
    getItem: (k) => (_memStore.has(k) ? _memStore.get(k) : null),
    setItem: (k, v) => _memStore.set(k, String(v)),
    removeItem: (k) => _memStore.delete(k),
    clear: () => _memStore.clear()
  };
}
/* ========================================================================
   SUITE DE VERIFICACIÓN — REFACTORIZACIONES DE COOLDOWN BEP-10 Y PRICING SWARM
   Ubicación: test/recent-refactors.test.js
   Ejecución: node --test .\test\recent-refactors.test.js
   ======================================================================== */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { pathToFileURL } from "node:url";

import { createSeederWireGate } from "../src/p2p/seeder-wire-gate.js";
import { createPtqviWireManager } from "../src/p2p/wire-handshake.js";
import { deriveNanoAccount } from "../src/nano/wallet.js";

const TEST_SEED = "0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF";
const TEST_HASH_A = "f6c50d9a6082dcd1e5e29307369ac8d1deee34c0";
const TEST_HASH_B = "baac0aa3a39e1ed0ed63422acafd9703b19854d2";
const VALID_PGP_FP = "AABBCCDDEEFF00112233445566778899AABBCCDD";
const ADMIN_JS_DIR = "C:\\xampp\\htdocs\\nanflix\\admin\\js";

function createMockWire(peerIdInput) {
  const wire = new EventEmitter();
  wire.peerId = peerIdInput;
  wire.remoteAddress = "127.0.0.1";
  wire.amChoking = false;
  wire.destroyed = false;
  wire.chokeCalls = 0;
  wire.unchokeCalls = 0;
  wire.destroyCalls = 0;
  wire.extendedHandshake = {};

  wire.choke = () => {
    wire.amChoking = true;
    wire.chokeCalls++;
  };
  wire.unchoke = () => {
    wire.amChoking = false;
    wire.unchokeCalls++;
  };
  wire.destroy = () => {
    wire.destroyed = true;
    wire.destroyCalls++;
    wire.emit("close");
  };
  wire.use = (ExtensionCtor) => {
    wire._ext = new ExtensionCtor(wire);
  };
  wire.extended = () => {};

  return wire;
}

/* ------------------------------------------------------------------------
   1. PTQVI: Cooldown agrupado por infoHash + clientPrefix en seeder-wire-gate.js
   ------------------------------------------------------------------------ */
test("1. seeder-wire-gate: agrupa cooldown por prefijo de cliente WebTorrent y aísla por infoHash", async () => {
  const { address: nodeWallet } = deriveNanoAccount(TEST_SEED, 0);
  const wireManager = createPtqviWireManager({
    nodeWallet,
    nodePgpFingerprint: VALID_PGP_FP
  });

  const gate = createSeederWireGate({
    wireManager,
    pushMonitorLog: () => {}
  });

  const debugMessages = [];
  const origDebug = console.debug;
  console.debug = (...args) => debugMessages.push(args.join(" "));

  try {
    const torrentA = new EventEmitter();
    torrentA.infoHash = TEST_HASH_A;
    torrentA.wires = [];

    const torrentB = new EventEmitter();
    torrentB.infoHash = TEST_HASH_B;
    torrentB.wires = [];

    gate.attachWireTracking(torrentA);
    gate.attachWireTracking(torrentB);

    const wireA1 = createMockWire("-WW0109-aaaaaaaaaaaa");
    const wireA2 = createMockWire("-WW0109-bbbbbbbbbbbb");
    const wireA3 = createMockWire("-WW0109-cccccccccccc");
    const wireB1 = createMockWire("-WW0109-dddddddddddd");

    torrentA.emit("wire", wireA1);
    torrentA.emit("wire", wireA2);
    torrentA.emit("wire", wireA3);
    torrentB.emit("wire", wireB1);

    assert.equal(wireA1.amChoking, true);
    assert.equal(wireA2.amChoking, true);
    assert.equal(wireA3.amChoking, true);
    assert.equal(wireB1.amChoking, true);

    await new Promise((r) => setTimeout(r, 8600));

    assert.equal(wireA1.destroyed, true);
    assert.equal(wireA2.destroyed, true);
    assert.equal(wireA3.destroyed, true);
    assert.equal(wireB1.destroyed, true);

    const gateDebugs = debugMessages.filter((m) => m.includes("[PTQVI BEP10-GATE]"));
    assert.equal(
      gateDebugs.length,
      2,
      `Se esperaban exactamente 2 logs agrupados por (infoHash:clientPrefix), se emitieron ${gateDebugs.length}`
    );
  } finally {
    console.debug = origDebug;
  }
});

/* ------------------------------------------------------------------------
   2. PTQVI: Normalización de infoHash en isPeerAuthorizedForTransfer()
   ------------------------------------------------------------------------ */
test("2. seeder-wire-gate: normaliza infoHash en mayúsculas y autoriza peer BEP-10 válido", () => {
  const { address: nodeWallet } = deriveNanoAccount(TEST_SEED, 0);
  const { address: peerWallet } = deriveNanoAccount(TEST_SEED, 1);

  const wireManager = createPtqviWireManager({
    nodeWallet,
    nodePgpFingerprint: VALID_PGP_FP
  });

  const gate = createSeederWireGate({
    wireManager,
    pushMonitorLog: () => {}
  });

  const peerHex = Buffer.from("-WW0109-123456789012", "utf8").toString("hex");
  wireManager.updatePeerIdentity(TEST_HASH_A, peerHex, {
    wallet: peerWallet,
    pgpFingerprint: VALID_PGP_FP
  });

  const authorized = gate.isPeerAuthorizedForTransfer(`  ${TEST_HASH_A.toUpperCase()}  `, peerHex);
  assert.equal(authorized, true);
});

/* ------------------------------------------------------------------------
   3. NANFLIX-ADMIN: Precisión 12 decimales, concurrencia y cleanup en pricing-swarm.js
   ------------------------------------------------------------------------ */
test("3. pricing-swarm: precisión decimal, sin duplicar cliente y limpieza de torrents al expirar", async () => {
  const domStubs = new Map([
    ["swarmStatus", { textContent: "" }],
    ["pricePerChunkInput", { value: "" }]
  ]);

  let clientInstances = 0;
  const removedHashes = [];

  class MockWebTorrent extends EventEmitter {
    constructor() {
      super();
      clientInstances++;
      this.destroyed = false;
      this.torrents = [];
    }
    get() {
      return null;
    }
    add(magnetURI, _opts, cb) {
      const t = new EventEmitter();
      const match = magnetURI.match(/btih:([a-f0-9]{40})/i);
      t.infoHash = match ? match[1].toLowerCase() : TEST_HASH_A;
      t.name = "Sintelcodi_FMP4.mp4";
      t.destroyed = false;
      t.pieces = new Array(10).fill(null);
      t.deselectCalls = 0;
      t.deselect = () => {
        t.deselectCalls++;
      };

      if (t.infoHash === TEST_HASH_A) {
        setTimeout(() => {
          t.length = 16384 * 500;
          t.pieceLength = 65536;
          if (typeof cb === "function") cb(t);
          t.emit("metadata");
        }, 30);
      }

      this.torrents.push(t);
      return t;
    }
    remove(target) {
      const hash = String(typeof target === "object" && target !== null ? target.infoHash : target || "").toLowerCase();
      removedHashes.push(hash);
      const idx = this.torrents.findIndex((t) => t.infoHash === hash);
      if (idx >= 0) {
        this.torrents[idx].destroyed = true;
        this.torrents.splice(idx, 1);
      }
    }
  }

  globalThis.window = {
    WebTorrent: MockWebTorrent,
    adminTorrentClient: null
  };
  globalThis.document = {
    getElementById: (id) => domStubs.get(id) || null
  };
  globalThis.localStorage = {
    _store: new Map(),
    getItem(k) {
      return this._store.has(k) ? this._store.get(k) : null;
    },
    setItem(k, v) {
      this._store.set(k, String(v));
    },
    removeItem(k) {
      this._store.delete(k);
    }
  };

  // Copiar todos los módulos .js de admin/js (incluyendo config.js) a un paquete ESM temporal
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nanflix-admin-esm-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ type: "module" }));
    for (const file of fs.readdirSync(ADMIN_JS_DIR)) {
      if (file.endsWith(".js")) {
        fs.copyFileSync(path.join(ADMIN_JS_DIR, file), path.join(tmpDir, file));
      }
    }

    const pricingSwarm = await import(pathToFileURL(path.join(tmpDir, "pricing-swarm.js")).href);

    // 3a. Idempotencia de initWebTorrentSeeder()
    const c1 = pricingSwarm.initWebTorrentSeeder();
    const c2 = pricingSwarm.initWebTorrentSeeder();
    assert.strictEqual(c1, c2);
    assert.equal(clientInstances, 1, "No debe instanciar dos clientes WebTorrent");

    // 3b. Cálculo exacto sin pérdida sub-CHK
    const smallMetrics = pricingSwarm.computeChunkPricingMetrics({
      totalBytes: 16384 * 500,
      durationMinutes: 10,
      pricePerChunkXno: 1e-10
    });
    assert.equal(smallMetrics.totalChunks16KB, 500);
    assert.equal(smallMetrics.chkPerChunk, 1);
    assert.equal(smallMetrics.totalChk, 500);
    assert.equal(smallMetrics.exactTotalXno, 5e-8);
    assert.equal(smallMetrics.visibleTotalXno, 0);

    const microMetrics = pricingSwarm.computeChunkPricingMetrics({
      totalBytes: 16384 * 20000,
      durationMinutes: 10,
      pricePerChunkXno: 1e-10
    });
    assert.equal(microMetrics.totalChk, 20000);
    assert.equal(microMetrics.exactTotalXno, 0.000002);
    assert.equal(microMetrics.visibleTotalXno, 0.000002);
    // 3c. Limpieza automática de torrent zombi cuando inspectTorrentMetadata expira
    await assert.rejects(
      () => pricingSwarm.inspectTorrentMetadata(`magnet:?xt=urn:btih:${TEST_HASH_B}`, 120),
      /Tiempo agotado/i
    );
    assert.equal(
      removedHashes.includes(TEST_HASH_B),
      true,
      "Debe remover el torrent huérfano del cliente WebTorrent al agotarse el timeout"
    );
    assert.equal(c1.torrents.length, 0, "No deben quedar torrents colgados en RAM");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
/* ========================================================================
   PTQVI NODE — ORQUESTADOR PRINCIPAL DEL DEMONIO MULTIPLATAFORMA
   ubicacion: src/daemon.js
   ======================================================================== */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startTrackerServer } from "./tracker/tracker.js";
import {
  createPtqviWireManager,
  TRUST_STATES,
  EXTENSION_NAME
} from "./p2p/wire-handshake.js";
import { createPtqviPaymentEngine } from "./p2p/wire-payment.js";
import { createPtqviSeederEngine } from "./p2p/seeder-engine.js";
import { createPtqviNanoBridge } from "./nano/recep-envios.js";
import { createPtqviTrustVerifier } from "./pgp/trust-verifier.js";
import { startPtqviHttpServer } from "./api/http-server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const DEFAULT_CONFIG_PATH = path.resolve(ROOT_DIR, "config/default.json");

export function loadConfig(overrides = {}) {
  const raw = fs.readFileSync(DEFAULT_CONFIG_PATH, "utf-8").replace(/^\uFEFF/, "");
  const base = JSON.parse(raw);

  return {
    ...base,
    network: {
      ...base.network,
      ...(overrides.apiHttpPort ? { apiHttpPort: Number(overrides.apiHttpPort) } : {}),
      ...(overrides.trackerWsPort ? { trackerWsPort: Number(overrides.trackerWsPort) } : {})
    },
    storage: {
      ...base.storage,
      ...(overrides.dataDir ? { dataDir: overrides.dataDir } : {})
    }
  };
}

function ensureStorageDirs(storageConfig) {
  const absData = path.resolve(ROOT_DIR, storageConfig.dataDir || "./data");
  const absTorrents = path.resolve(ROOT_DIR, storageConfig.torrentsDir || "./data/torrents");
  const absUi = path.resolve(ROOT_DIR, "ui");

  fs.mkdirSync(absData, { recursive: true });
  fs.mkdirSync(absTorrents, { recursive: true });

  return {
    absRoot: ROOT_DIR,
    absData,
    absTorrents,
    absUi
  };
}

export async function startPtqviDaemon(overrides = {}) {
  const config = loadConfig(overrides);
  const paths = ensureStorageDirs(config.storage);

  // Escudo contra excepciones asíncronas no capturadas en sockets P2P/WebRTC
  process.on("uncaughtException", (err) => {
    console.error(`[PTQVI DAEMON WARN] Excepción asíncrona capturada: ${err?.message || err}`);
  });

  process.on("unhandledRejection", (reason) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    console.error(`[PTQVI DAEMON WARN] Promesa rechazada no manejada: ${msg}`);
  });

  console.log("=========================================================");
  console.log(` PTQVI NODE // ${config.nodeName}`);
  console.log(` Plataforma: ${process.platform} (${process.arch}) | Node ${process.version}`);
  console.log(` Wire BEP-10: ${EXTENSION_NAME} | Almacenamiento: ${paths.absTorrents}`);
  console.log("=========================================================");

  // 1. Verificador PGP (Web of Trust, Mingueros y La Mita)
  const trustVerifier = createPtqviTrustVerifier({
    dataDir: paths.absData,
    adminFingerprint: config.pgp?.adminFingerprint
  });

  // 2. Puente On-Chain Nano (RPC + Firma Ed25519 + Auto-Pocket)
  const nanoBridge = createPtqviNanoBridge({
    config,
    dataDir: paths.absData
  });

  // 3. Gestor Wire BEP-10 (nanflix_xno_wire + contabilidad 16 KB)
  const wireManager = createPtqviWireManager({
    getNodeIdentity: () => ({
      wallet: nanoBridge.getActiveWalletAddress(),
      pgpFingerprint: config.pgp?.nodeFingerprint || "",
      trustState: TRUST_STATES.MINGUERO
    }),
    resolvePeerTrust: (fp) => trustVerifier.resolvePeerTrust(fp)
  });

  // Vincular progreso de redención de La Mita al recibir bloques de un peer sancionado
  wireManager.events.on("mita:progress", ({ pgpFingerprint, infoHash, creditedChunks16KB }) => {
    if (pgpFingerprint) {
      trustVerifier.recordMitaWork(pgpFingerprint, {
        infoHash,
        chunks16KB: creditedChunks16KB
      });
    }
  });

  // 4. Motor de Liquidación P2P (60/30/10 + exclusión Mita)
  const paymentEngine = createPtqviPaymentEngine({
    wireManager,
    config,
    executeOnChainBatch: (recipients) => nanoBridge.executeOnChainBatch(recipients),
    verifyOnChainReceipt: (txHash, recipient) => nanoBridge.verifyOnChainReceipt(txHash, recipient)
  });

  // 5. Tracker WebSocket WebRTC (Puerto 8000)
  const tracker = await startTrackerServer({
    port: config.network.trackerWsPort,
    host: config.network.host
  });

  // 6. Motor Seeder WebTorrent persistente en disco
  const seederEngine = createPtqviSeederEngine({
    torrentsDir: paths.absTorrents,
    dataDir: paths.absData,
    wireManager,
    paymentEngine,
    config
  });

  const restoredCount = await seederEngine.restorePersistedTorrents();
  if (restoredCount > 0) {
    console.log(`[PTQVI DAEMON] ${restoredCount} bobina(s) restaurada(s) desde almacenamiento local.`);
  }

  // Iniciar ciclos automáticos de Nano (auto-pocket y liquidación periódica)
  const settlementMs = Number(config.nano?.settlementIntervalMs) || 30000;
  if (config.nano?.autoPocketReceivable !== false) {
    nanoBridge.startAutoPocket(settlementMs);
  }
  paymentEngine.startAutoSettlement(settlementMs);

  // 7. Servidor HTTP API + Interfaz Web de La Tulpa (Puerto 9000)
  const httpServer = await startPtqviHttpServer({
    config,
    paths,
    tracker,
    seederEngine,
    wireManager,
    paymentEngine,
    nanoBridge,
    trustVerifier
  });

  // Apagado limpio multiplataforma (Windows Ctrl+C / Linux systemd / Android Termux)
  let isShuttingDown = false;
  const shutdown = async () => {
    if (isShuttingDown) return;
    isShuttingDown = true;

    console.log("\n[PTQVI DAEMON] Apagando servicios de forma segura...");
    paymentEngine.stopAutoSettlement();
    nanoBridge.stopAutoPocket();
    await httpServer.stop();
    await seederEngine.stop();
    await tracker.stop();
    process.exit(0);
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  return {
    config,
    paths,
    tracker,
    seederEngine,
    wireManager,
    paymentEngine,
    nanoBridge,
    trustVerifier,
    httpServer
  };
}

// Permite ejecutar directamente `node src/daemon.js`
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  startPtqviDaemon().catch((err) => {
    console.error("[PTQVI FATAL] No se pudo iniciar el nodo:", err);
    process.exit(1);
  });
}
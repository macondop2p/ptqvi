/* ========================================================================
   PTQVI NODE — ORQUESTADOR PRINCIPAL DEL DEMONIO MULTIPLATAFORMA
   ubicacion: src/daemon.js
   ======================================================================== */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startTrackerServer } from "./tracker/tracker.js";
import { createPtqviWireManager, TRUST_STATES, EXTENSION_NAME } from "./p2p/wire-handshake.js";
import { createPtqviPaymentEngine } from "./p2p/wire-payment.js";
import { createPtqviSeederEngine } from "./p2p/seeder-engine.js";
import { createPtqviNanoBridge } from "./nano/recep-envios.js";
import { createPtqviTrustVerifier } from "./pgp/trust-verifier.js";
import { startPtqviHttpServer } from "./api/http-server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const DEFAULT_CONFIG_PATH = path.resolve(ROOT_DIR, "config/default.json");

let _globalGuardsInstalled = false;
let _daemonBooted = false;

function installProcessGuards() {
  if (_globalGuardsInstalled) return;
  _globalGuardsInstalled = true;

  process.on("uncaughtException", (err) => {
    const detail = err?.stack || String(err);
    if (!_daemonBooted) {
      console.error(`[PTQVI FATAL] Error crítico durante el arranque:\n${detail}`);
      process.exit(1);
    }
    console.error(`[PTQVI DAEMON WARN] Excepción asíncrona capturada:\n${detail}`);
  });

  process.on("unhandledRejection", (reason) => {
    const detail = reason instanceof Error ? reason.stack || reason.message : String(reason);
    console.error(`[PTQVI DAEMON WARN] Promesa rechazada no manejada:\n${detail}`);
  });
}

function parseValidPort(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Puerto de red inválido: ${value}`);
  }
  return port;
}

export function loadConfig(overrides = {}) {
  const configPath = overrides.configPath
    ? path.resolve(overrides.configPath)
    : DEFAULT_CONFIG_PATH;

  if (!fs.existsSync(configPath)) {
    throw new Error(`Archivo de configuración no encontrado: ${configPath}`);
  }

  const raw = fs.readFileSync(configPath, "utf-8").replace(/^\uFEFF/, "");
  const base = JSON.parse(raw);

  const customDataDir = overrides.dataDir ? String(overrides.dataDir).trim() : "";

  return {
    ...base,
    network: {
      ...base.network,
      apiHttpPort: parseValidPort(overrides.apiHttpPort, base.network?.apiHttpPort || 9000),
      trackerWsPort: parseValidPort(overrides.trackerWsPort, base.network?.trackerWsPort || 8000)
    },
    storage: {
      ...base.storage,
      ...(customDataDir
        ? {
            dataDir: customDataDir,
            torrentsDir: overrides.torrentsDir || path.join(customDataDir, "torrents")
          }
        : {})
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
  installProcessGuards();
  _daemonBooted = false;

  const config = loadConfig(overrides);
  const paths = ensureStorageDirs(config.storage);

  console.log("=========================================================");
  console.log(` PTQVI NODE // ${config.nodeName}`);
  console.log(` Plataforma: ${process.platform} (${process.arch}) | Node ${process.version}`);
  console.log(` Wire BEP-10: ${EXTENSION_NAME} | Almacenamiento: ${paths.absTorrents}`);
  console.log("=========================================================");

  let tracker = null;
  let seederEngine = null;
  let httpServer = null;
  let paymentEngine = null;
  let nanoBridge = null;

  try {
    // 1. Verificador PGP (Web of Trust, Mingueros y La Mita)
    const trustVerifier = createPtqviTrustVerifier({
      dataDir: paths.absData,
      adminFingerprint: config.pgp?.adminFingerprint
    });

    // 2. Puente On-Chain Nano (RPC + Firma Ed25519 + Auto-Pocket)
    nanoBridge = createPtqviNanoBridge({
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
    paymentEngine = createPtqviPaymentEngine({
      wireManager,
      config,
      executeOnChainBatch: (recipients) => nanoBridge.executeOnChainBatch(recipients),
      verifyOnChainReceipt: (txHash, recipient) => nanoBridge.verifyOnChainReceipt(txHash, recipient)
    });

    // 5. Tracker WebSocket WebRTC (Puerto 8000)
    tracker = await startTrackerServer({
      port: config.network.trackerWsPort,
      host: config.network.host
    });

    // 6. Motor Seeder WebTorrent persistente en disco
    seederEngine = createPtqviSeederEngine({
      torrentsDir: paths.absTorrents,
      dataDir: paths.absData,
      wireManager,
      paymentEngine,
      config
    });

    // 7. Servidor HTTP API + Interfaz Web de La Tulpa (Puerto 9000)
    httpServer = await startPtqviHttpServer({
      config,
      paths,
      tracker,
      seederEngine,
      wireManager,
      paymentEngine,
      nanoBridge,
      trustVerifier
    });

    _daemonBooted = true;

    // 8. Restauración aislada de bobinas persistidas en disco
    try {
      const restoredCount = await seederEngine.restorePersistedTorrents();
      if (restoredCount > 0) {
        console.log(
          `[PTQVI DAEMON] ${restoredCount} bobina(s) restaurada(s) desde almacenamiento local.`
        );
      }
    } catch (err) {
      console.warn(`[PTQVI DAEMON WARN] Error restaurando bobinas previas: ${err.message}`);
    }

    // Iniciar ciclos automáticos de Nano (auto-pocket y liquidación periódica)
    const settlementMs = Number(config.nano?.settlementIntervalMs) || 30000;
    if (config.nano?.autoPocketReceivable !== false) {
      nanoBridge.startAutoPocket(settlementMs);
    }
    paymentEngine.startAutoSettlement(settlementMs);

    // Apagado limpio multiplataforma (Windows Ctrl+C / Linux systemd / Android Termux)
    let isShuttingDown = false;
    const stopAllServices = async () => {
      if (isShuttingDown) return;
      isShuttingDown = true;

      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);

      paymentEngine?.stopAutoSettlement();
      nanoBridge?.stopAutoPocket();
      if (httpServer) await httpServer.stop();
      if (seederEngine) await seederEngine.stop();
      if (tracker) await tracker.stop();
    };

    const onSignal = async () => {
      console.log("\n[PTQVI DAEMON] Apagando servicios de forma segura...");
      const forceExitTimer = setTimeout(() => {
        console.warn("[PTQVI DAEMON] Tiempo de cierre agotado, forzando salida.");
        process.exit(1);
      }, 5000);
      forceExitTimer.unref();

      try {
        await stopAllServices();
      } catch (err) {
        console.error(`[PTQVI DAEMON] Error durante el cierre: ${err.message}`);
      } finally {
        clearTimeout(forceExitTimer);
        process.exit(0);
      }
    };

    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);

    return {
      config,
      paths,
      tracker,
      seederEngine,
      wireManager,
      paymentEngine,
      nanoBridge,
      trustVerifier,
      httpServer,
      stop: stopAllServices
    };
  } catch (bootErr) {
    // Reversión limpia si algún servicio falló durante el arranque
    paymentEngine?.stopAutoSettlement?.();
    nanoBridge?.stopAutoPocket?.();
    if (httpServer) await httpServer.stop().catch(() => {});
    if (seederEngine) await seederEngine.stop().catch(() => {});
    if (tracker) await tracker.stop().catch(() => {});
    throw bootErr;
  }
}

// Permite ejecutar directamente `node src/daemon.js`
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  startPtqviDaemon().catch((err) => {
    console.error("[PTQVI FATAL] No se pudo iniciar el nodo:", err);
    process.exit(1);
  });
}
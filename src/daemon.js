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
let _activeBootsInProgress = 0;

function installProcessGuards() {
  if (_globalGuardsInstalled) return;
  _globalGuardsInstalled = true;

  let recentCrashCount = 0;
  let lastCrashTs = 0;

  process.on("uncaughtException", (err) => {
    const detail = err?.stack || String(err);
    if (_activeBootsInProgress > 0) {
      console.error(`[PTQVI FATAL] Error crítico durante el arranque:\n${detail}`);
      process.exit(1);
    }

    const now = Date.now();
    recentCrashCount = now - lastCrashTs < 5000 ? recentCrashCount + 1 : 1;
    lastCrashTs = now;

    console.error(`[PTQVI DAEMON WARN] Excepción asíncrona capturada:\n${detail}`);
    if (recentCrashCount >= 5) {
      console.error("[PTQVI FATAL] Demasiadas excepciones consecutivas; reiniciando proceso.");
      process.exit(1);
    }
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
  const rawConfigPath = overrides.configPath || process.env.PTQVI_CONFIG || "";
  const configPath = rawConfigPath
    ? path.resolve(String(rawConfigPath).trim())
    : DEFAULT_CONFIG_PATH;

  if (!fs.existsSync(configPath)) {
    throw new Error(`Archivo de configuración no encontrado: ${configPath}`);
  }

  const raw = fs.readFileSync(configPath, "utf-8").replace(/^\uFEFF/, "");
  const base = JSON.parse(raw);

  const apiHttpPort = parseValidPort(
    overrides.apiHttpPort ?? process.env.PTQVI_HTTP_PORT,
    base.network?.apiHttpPort || 9000
  );
  const trackerWsPort = parseValidPort(
    overrides.trackerWsPort ?? process.env.PTQVI_TRACKER_PORT,
    base.network?.trackerWsPort || 8000
  );

  if (apiHttpPort === trackerWsPort) {
    throw new Error(
      `Conflicto de puertos: apiHttpPort y trackerWsPort no pueden usar el mismo puerto (${apiHttpPort}).`
    );
  }

  const customDataDir = overrides.dataDir ? String(overrides.dataDir).trim() : "";
  const customTorrentsDir = overrides.torrentsDir
    ? String(overrides.torrentsDir).trim()
    : customDataDir
    ? path.join(customDataDir, "torrents")
    : "";
  const customStateFile = overrides.stateFile
    ? String(overrides.stateFile).trim()
    : customDataDir
    ? path.join(customDataDir, "node-state.json")
    : "";
  const customUiDir = overrides.uiDir ? String(overrides.uiDir).trim() : "";

  return {
    ...base,
    nodeName: String(
      overrides.nodeName || process.env.PTQVI_NODE_NAME || base.nodeName || "PTQVI-NODE"
    ).trim(),
    network: {
      ...base.network,
      host: String(overrides.host || process.env.PTQVI_HOST || base.network?.host || "0.0.0.0").trim(),
      apiHttpPort,
      trackerWsPort
    },
    storage: {
      ...base.storage,
      ...(customDataDir ? { dataDir: customDataDir } : {}),
      ...(customTorrentsDir ? { torrentsDir: customTorrentsDir } : {}),
      ...(customStateFile ? { stateFile: customStateFile } : {}),
      ...(customUiDir ? { uiDir: customUiDir } : {})
    }
  };
}

function ensureStorageDirs(storageConfig = {}) {
  const absData = path.resolve(ROOT_DIR, storageConfig.dataDir || "./data");
  const absTorrents = path.resolve(ROOT_DIR, storageConfig.torrentsDir || "./data/torrents");
  const absStateFile = path.resolve(ROOT_DIR, storageConfig.stateFile || "./data/node-state.json");
  const absUi = path.resolve(ROOT_DIR, storageConfig.uiDir || "./ui");

  fs.mkdirSync(absData, { recursive: true });
  fs.mkdirSync(absTorrents, { recursive: true });
  fs.mkdirSync(path.dirname(absStateFile), { recursive: true });

  return {
    absRoot: ROOT_DIR,
    absData,
    absTorrents,
    absStateFile,
    absUi
  };
}

async function safeStopResource(label, fn, timeoutMs = 1500) {
  if (typeof fn !== "function") return;
  let timer = null;
  try {
    await Promise.race([
      Promise.resolve().then(() => fn()),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timeout (${timeoutMs}ms)`)), timeoutMs);
      })
    ]);
  } catch (err) {
    console.warn(`[PTQVI DAEMON WARN] Error deteniendo ${label}: ${err?.message || err}`);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function startPtqviDaemon(overrides = {}) {
  installProcessGuards();
  _activeBootsInProgress++;

  let tracker = null;
  let seederEngine = null;
  let httpServer = null;
  let paymentEngine = null;
  let nanoBridge = null;
  let wireManager = null;
  let trustVerifier = null;

  try {
    const config = loadConfig(overrides);
    const paths = ensureStorageDirs(config.storage);

    // 1. Verificador PGP (Web of Trust, Mingueros y La Mita)
    trustVerifier = createPtqviTrustVerifier({
      dataDir: paths.absData,
      adminFingerprint: config.pgp?.adminFingerprint,
      ...(config.pgp?.adminPublicKeyArmored
        ? { adminPublicKeyArmored: config.pgp.adminPublicKeyArmored }
        : {})
    });

    // 2. Puente On-Chain Nano (RPC + Firma Ed25519 + Auto-Pocket)
    nanoBridge = createPtqviNanoBridge({
      config,
      dataDir: paths.absData
    });

    nanoBridge.events.on("tx:error", ({ recipient, sendHash, error }) => {
      console.warn(
        `[PTQVI NANO WARN] Error TX (${recipient || sendHash || "desconocido"}): ${error}`
      );
    });

    // 3. Gestor Wire BEP-10 (nanflix_xno_wire + contabilidad 16 KB)
    wireManager = createPtqviWireManager({
      getNodeIdentity: () => ({
        wallet: nanoBridge.getActiveWalletAddress(),
        pgpFingerprint:
          config.pgp?.nodeFingerprint ||
          trustVerifier.getTrustSummary?.()?.adminFingerprint ||
          "",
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
      verifyOnChainReceipt: (txHash, recipient, opts) =>
        nanoBridge.verifyOnChainReceipt(txHash, recipient, opts)
    });

    paymentEngine.events.on("payout:error", ({ error }) => {
      console.warn(`[PTQVI PAYOUT WARN] Error en ciclo de liquidación: ${error}`);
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
      trustVerifier,
      config
    });

    seederEngine.events.on("error", (err) => {
      console.warn(`[PTQVI SEEDER WARN] ${err?.message || err}`);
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

    const activeWallet = nanoBridge.getActiveWalletAddress() || "(sin wallet configurada)";
    console.log("=========================================================");
    console.log(` PTQVI NODE // ${config.nodeName}`);
    console.log(` Plataforma   : ${process.platform} (${process.arch}) | Node ${process.version}`);
    console.log(` API / UI     : http://${config.network.host}:${config.network.apiHttpPort}`);
    console.log(` Tracker WS   : ws://${config.network.host}:${config.network.trackerWsPort}`);
    console.log(` Wire BEP-10  : ${EXTENSION_NAME}`);
    console.log(` Wallet Nodo  : ${activeWallet}`);
    console.log(` Almacén      : ${paths.absTorrents}`);
    if (process.platform === "win32" && process.stdout.isTTY) {
      console.log(" Tip Windows  : Si la consola se pausa al hacer clic, pulsa Esc/Enter.");
    }
    console.log("=========================================================");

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
      process.off("SIGBREAK", onSignal);

      // Segunda pulsación de Ctrl+C fuerza salida inmediata sin esperar sockets
      const forceImmediateExit = () => {
        console.warn("\n[PTQVI DAEMON] Salida inmediata solicitada.");
        process.exit(130);
      };
      process.once("SIGINT", forceImmediateExit);
      process.once("SIGBREAK", forceImmediateExit);

      paymentEngine?.stopAutoSettlement?.();
      nanoBridge?.stopAutoPocket?.();

      // Cierre acotado por etapa (máx 1.5s por servicio para evitar bloqueos de keep-alive/WebRTC)
      await safeStopResource("HTTP Server", () => httpServer?.stop?.(), 1000);
      await safeStopResource("Seeder Engine", () => seederEngine?.stop?.(), 1500);
      await safeStopResource("Tracker WS", () => tracker?.stop?.(), 800);
      await safeStopResource("Wire Manager", () => wireManager?.stop?.(), 500);
      await safeStopResource("Trust Verifier", () => trustVerifier?.flush?.(), 500);
    };

    const onSignal = async () => {
      console.log("\n[PTQVI DAEMON] Apagando servicios (pulsa Ctrl+C de nuevo para forzar)...");
      const forceExitTimer = setTimeout(() => {
        console.warn("[PTQVI DAEMON] Tiempo de cierre agotado, forzando salida.");
        process.exit(0);
      }, 3000);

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
    process.on("SIGBREAK", onSignal);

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
    await safeStopResource("HTTP Server", () => httpServer?.stop?.(), 1000);
    await safeStopResource("Seeder Engine", () => seederEngine?.stop?.(), 1500);
    await safeStopResource("Tracker WS", () => tracker?.stop?.(), 800);
    await safeStopResource("Wire Manager", () => wireManager?.stop?.(), 500);
    await safeStopResource("Trust Verifier", () => trustVerifier?.flush?.(), 500);
    throw bootErr;
  } finally {
    _activeBootsInProgress = Math.max(0, _activeBootsInProgress - 1);
  }
}

// Permite ejecutar directamente `node src/daemon.js`
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  startPtqviDaemon().catch((err) => {
    console.error("[PTQVI FATAL] No se pudo iniciar el nodo:", err);
    process.exit(1);
  });
}
#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startPtqviDaemon } from "../src/daemon.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_PATH = path.resolve(__dirname, "../package.json");

function getNodeVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(PKG_PATH, "utf-8"));
    return pkg.version || "0.1.0";
  } catch {
    return "0.1.0";
  }
}

function parsePort(rawValue, flagName) {
  const port = Number(rawValue);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Puerto inválido para ${flagName}: "${rawValue}" (debe ser un entero entre 1 y 65535).`);
  }
  return port;
}

function parseFlags(argv) {
  const flags = {};

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    const eqIndex = token.indexOf("=");
    const key = eqIndex !== -1 ? token.slice(0, eqIndex) : token;
    const inlineVal = eqIndex !== -1 ? token.slice(eqIndex + 1) : null;

    const readValue = () => {
      if (inlineVal !== null) return inlineVal;
      if (i + 1 >= argv.length || argv[i + 1].startsWith("-")) {
        throw new Error(`La bandera ${key} requiere un valor.`);
      }
      return argv[++i];
    };

    switch (key) {
      case "--api-port":
        flags.apiHttpPort = parsePort(readValue(), "--api-port");
        break;
      case "--tracker-port":
        flags.trackerWsPort = parsePort(readValue(), "--tracker-port");
        break;
      case "--host":
        flags.host = readValue().trim();
        break;
      case "--data-dir":
        flags.dataDir = readValue().trim();
        break;
      default:
        throw new Error(`Opción desconocida: "${token}". Usa --help para ver los parámetros válidos.`);
    }
  }

  return flags;
}

function printHelp() {
  console.log(`
PTQVI Node CLI v${getNodeVersion()}

Uso:
  ptqvi [start] [opciones]
  ptqvi --help | -h
  ptqvi --version | -v

Opciones:
  --api-port <puerto>      Puerto HTTP para API REST e interfaz de La Tulpa (default: 9000)
  --tracker-port <puerto>  Puerto WebSocket para señalización WebRTC (default: 8000)
  --host <ip>              Interfaz de red de escucha (default: 0.0.0.0)
  --data-dir <ruta>        Directorio raíz para estado y bobinas sembradas (default: ./data)

Ejemplos:
  ptqvi start
  ptqvi start --api-port 9000 --tracker-port 8000 --data-dir ./data
  ptqvi --api-port=9090 --host=127.0.0.1
`.trim());
}

const rawArgs = process.argv.slice(2);
const firstArg = rawArgs[0];

if (firstArg === "--help" || firstArg === "-h" || firstArg === "help") {
  printHelp();
  process.exit(0);
}

if (firstArg === "--version" || firstArg === "-v" || firstArg === "version") {
  console.log(`ptqvi-node v${getNodeVersion()}`);
  process.exit(0);
}

const hasExplicitStart = firstArg === "start";
const flagArgs = hasExplicitStart ? rawArgs.slice(1) : rawArgs;

if (firstArg && !hasExplicitStart && !firstArg.startsWith("-")) {
  console.error(`[PTQVI CLI ERROR] Subcomando desconocido: "${firstArg}"\n`);
  printHelp();
  process.exit(1);
}

let overrides = {};
try {
  overrides = parseFlags(flagArgs);
} catch (err) {
  console.error(`[PTQVI CLI ERROR] ${err.message}`);
  process.exit(1);
}

startPtqviDaemon(overrides).catch((err) => {
  console.error("[PTQVI FATAL] No se pudo iniciar el nodo:", err);
  process.exit(1);
});
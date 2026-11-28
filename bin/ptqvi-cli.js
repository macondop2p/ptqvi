#!/usr/bin/env node
import { startPtqviDaemon } from "../src/daemon.js";

const args = process.argv.slice(2);
const command = args[0] || "start";

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--api-port" && argv[i + 1]) flags.apiHttpPort = Number(argv[++i]);
    if (argv[i] === "--tracker-port" && argv[i + 1]) flags.trackerWsPort = Number(argv[++i]);
    if (argv[i] === "--data-dir" && argv[i + 1]) flags.dataDir = argv[++i];
  }
  return flags;
}

if (command === "start") {
  const overrides = parseFlags(args.slice(1));
  startPtqviDaemon(overrides).catch((err) => {
    console.error("[PTQVI FATAL] No se pudo iniciar el nodo:", err);
    process.exit(1);
  });
} else {
  console.log("Uso: ptqvi start [--api-port 9000] [--tracker-port 8000] [--data-dir ./data]");
}
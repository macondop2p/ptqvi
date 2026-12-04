/* ========================================================================
   PTQVI NODE — ENDPOINTS REST DE TELEMETRÍA, NANO XNO Y GOBERNANZA PGP
   ubicacion: src/api/routes-governance.js
   ======================================================================== */

import fs from "node:fs";
import path from "node:path";
import { HttpError, sendJson, readJsonBody } from "./http-utils.js";
import { loadNodeSeed, saveEncryptedKeystore } from "../nano/recep-envios.js";
import { deriveNanoAccount } from "../nano/wallet.js";

const RPC_HEALTH_CACHE_TTL_MS = 15000;
const RAW_PER_DECI_CHK = 10000000000000000000n; // 10^19 raw = 0.1 CHK (10^-11 XNO)
const NANO_SEED_HEX_REGEX = /^[0-9A-F]{64}$/;
const HTTP_URL_REGEX = /^https?:\/\/.+/i;

function withTimeout(promise, ms, label = "RPC timeout") {
  let timerId = null;
  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => reject(new Error(label)), ms);
  });

  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timerId) clearTimeout(timerId);
  });
}

function rawToExactXnoNumber(rawString) {
  try {
    const clean = String(rawString || "0").trim();
    if (!/^\d+$/.test(clean) || clean === "0") return 0;
    const deciChk = BigInt(clean) / RAW_PER_DECI_CHK;
    return Number((Number(deciChk) / 1e11).toFixed(11));
  } catch {
    return 0;
  }
}

function persistNanoConfigPatch(configFilePath, nanoPatch) {
  if (!configFilePath) return;
  try {
    let current = {};
    if (fs.existsSync(configFilePath)) {
      const raw = fs.readFileSync(configFilePath, "utf-8").replace(/^\uFEFF/, "");
      current = JSON.parse(raw);
    }
    current.nano = {
      ...(current.nano && typeof current.nano === "object" ? current.nano : {}),
      ...nanoPatch
    };
    fs.mkdirSync(path.dirname(configFilePath), { recursive: true });
    fs.writeFileSync(configFilePath, JSON.stringify(current, null, 2), "utf-8");
  } catch (err) {
    console.warn(`[PTQVI CONFIG] No se pudo persistir nano config en disco: ${err.message}`);
  }
}

export function createGovernanceRoutesHandler({
  config = {},
  paths = {},
  startTimeMs = Date.now(),
  tracker = null,
  seederEngine = null,
  paymentEngine = null,
  nanoBridge = null,
  trustVerifier = null
}) {
  let cachedNanoHealth = null;
  let cachedNanoHealthAt = 0;
  let cachedNanoWallet = "";

  async function queryNanoHealth(nodeWallet) {
    const now = Date.now();
    const cleanWallet = String(nodeWallet || "").trim().toLowerCase();

    if (
      cachedNanoHealth &&
      cachedNanoWallet === cleanWallet &&
      now - cachedNanoHealthAt < RPC_HEALTH_CACHE_TTL_MS
    ) {
      return cachedNanoHealth;
    }

    const health = {
      connected: false,
      blocksChecked: 0,
      blocksUnchecked: 0,
      balanceRaw: "0",
      balanceXno: 0
    };

    if (!nanoBridge?.callRpc) {
      return health;
    }

    const calls = [withTimeout(nanoBridge.callRpc("block_count"), 1500, "block_count timeout")];
    if (cleanWallet) {
      calls.push(
        withTimeout(
          nanoBridge.callRpc("account_info", { account: cleanWallet }),
          1500,
          "account_info timeout"
        )
      );
    }

    const [blockRes, accountRes] = await Promise.allSettled(calls);

    if (blockRes?.status === "fulfilled" && blockRes.value) {
      health.connected = true;
      health.blocksChecked = Number(blockRes.value.count || 0);
      health.blocksUnchecked = Number(blockRes.value.unchecked || 0);
    }

    if (accountRes?.status === "fulfilled" && accountRes.value) {
      health.connected = true;
      const rawBal = String(accountRes.value.balance || "0").trim();
      health.balanceRaw = /^\d+$/.test(rawBal) ? rawBal : "0";
      health.balanceXno = rawToExactXnoNumber(health.balanceRaw);
    }

    cachedNanoHealth = health;
    cachedNanoHealthAt = now;
    cachedNanoWallet = cleanWallet;
    return health;
  }

  async function handlePublicGovernanceRoutes(req, res, pathname) {
    if (req.method === "GET" && (pathname === "/api/status" || pathname === "/api/health")) {
      const trackerStats = tracker?.getStats ? tracker.getStats() : { running: false };
      const swarmStats = seederEngine?.getSwarmTelemetry
        ? seederEngine.getSwarmTelemetry()
        : { running: false };
      const trustStats = trustVerifier?.getTrustSummary ? trustVerifier.getTrustSummary() : {};
      const nodeWallet = nanoBridge?.getActiveWalletAddress
        ? nanoBridge.getActiveWalletAddress()
        : "";
      const hasNodeSeed = Boolean(nanoBridge?.hasNodeSeed?.());
      const rpcConfig = nanoBridge?.getRpcConfig ? nanoBridge.getRpcConfig() : {};

      const nanoHealth = await queryNanoHealth(nodeWallet);
      const rawPerChunk16KB = String(
        config?.nano?.rawPerChunk16KB ||
          config?.economics?.rawPerChunk16KB ||
          "100000000000000000000"
      );

      const seederShareLicensed =
        Number(config?.economics?.seederShareLicensed ?? config?.nano?.seederShareLicensed) || 0.4;
      const seederShareFree =
        Number(config?.economics?.seederShareFree ?? config?.nano?.seederShareFree) || 0.9;

      const tulpaState = {
        stoneWebTorrent: Boolean(swarmStats.running),
        stoneNanoRpc: Boolean(nanoHealth.connected),
        stonePgp: Boolean(trustStats.adminFingerprint),
        flameBlueRouting: Boolean(trackerStats.running && swarmStats.running),
        flameYellowAllies: Number(swarmStats.totalPeers || 0) > 0,
        hasNodeSeed,
        rpcConfig
      };

      sendJson(res, 200, {
        ok: true,
        nodeName: config.nodeName || "PTQVI-NODE",
        platform: `${process.platform}-${process.arch}`,
        uptimeSeconds: Math.floor((Date.now() - startTimeMs) / 1000),
        tulpa: tulpaState,
        tracker: trackerStats,
        p2p: {
          activeTorrents: swarmStats.activeTorrents || 0,
          connectedPeers: swarmStats.totalPeers || 0,
          downloadSpeedKB: swarmStats.downloadSpeedKB || 0,
          uploadSpeedKB: swarmStats.uploadSpeedKB || 0,
          uploadSpeedMbps: Number((((swarmStats.uploadSpeedKB || 0) * 8) / 1024).toFixed(2)),
          downloadSpeedMbps: Number((((swarmStats.downloadSpeedKB || 0) * 8) / 1024).toFixed(2)),
          torrents: swarmStats.torrents || []
        },
        nano: {
          walletAddress: nodeWallet,
          hasNodeSeed,
          rpcConfig,
          rawPerChunk16KB,
          seederShareLicensed,
          seederShareFree,
          ...nanoHealth
        },
        pgp: trustStats
      });
      return true;
    }

    if (req.method === "GET" && pathname === "/api/trust") {
      const summary = trustVerifier?.getTrustSummary ? trustVerifier.getTrustSummary() : {};
      sendJson(res, 200, { ok: true, ...summary });
      return true;
    }

    if (req.method === "GET" && pathname === "/api/payments") {
      const history = paymentEngine?.getRecentPayments
        ? paymentEngine.getRecentPayments()
        : paymentEngine?.getLedger
          ? paymentEngine.getLedger()
          : [];
      sendJson(res, 200, { ok: true, count: history.length, payments: history });
      return true;
    }

    return false;
  }

  async function handleAdminGovernanceRoutes(req, res, pathname) {
    if (req.method === "POST" && pathname === "/api/nano/config") {
      if (!nanoBridge) throw new HttpError(503, "Puente Nano RPC no inicializado.");
      const body = await readJsonBody(req);

      const rpcUrl = typeof body.rpcUrl === "string" ? body.rpcUrl.trim() : "";
      if (rpcUrl && !HTTP_URL_REGEX.test(rpcUrl)) {
        throw new HttpError(400, "La URL del nodo RPC Nano debe iniciar con http:// o https://.");
      }

      const nextApiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : undefined;
      const nextLocalPowOnly =
        typeof body.localPowOnly === "boolean" ? body.localPowOnly : undefined;
      const passphrase = typeof body.passphrase === "string" ? body.passphrase : "";

      if (passphrase) {
        if (passphrase.trim().length < 8) {
          throw new HttpError(400, "La contraseña del keystore debe tener al menos 8 caracteres visibles.");
        }
        const targetKeystorePath =
          nanoBridge.keystorePath ||
          path.resolve(paths.absData || config?.storage?.dataDir || "./data", "nano-keystore.json");

        try {
          loadNodeSeed({ keystorePath: targetKeystorePath, passphrase });
        } catch (err) {
          throw new HttpError(400, `No se pudo desbloquear el keystore: ${err.message}`);
        }

        process.env.PTQVI_KEYSTORE_PASS = passphrase;
        nanoBridge.setKeystorePassphrase?.(passphrase);
      }

      const updatedRpc = nanoBridge.setRpcConfig
        ? nanoBridge.setRpcConfig({
            ...(rpcUrl ? { rpcUrl } : {}),
            ...(nextApiKey !== undefined ? { apiKey: nextApiKey } : {}),
            ...(nextLocalPowOnly !== undefined ? { localPowOnly: nextLocalPowOnly } : {})
          })
        : {};

      config.nano = {
        ...(config.nano && typeof config.nano === "object" ? config.nano : {}),
        ...(rpcUrl ? { rpcUrl } : {}),
        ...(nextApiKey !== undefined ? { apiKey: nextApiKey } : {}),
        ...(nextLocalPowOnly !== undefined ? { localPowOnly: nextLocalPowOnly } : {})
      };

      const configFile = paths.configFile || paths.absConfigFile || "";
      if (configFile) {
        persistNanoConfigPatch(configFile, {
          ...(rpcUrl ? { rpcUrl } : {}),
          ...(nextApiKey !== undefined ? { apiKey: nextApiKey } : {}),
          ...(nextLocalPowOnly !== undefined ? { localPowOnly: nextLocalPowOnly } : {})
        });
      }

      cachedNanoHealthAt = 0;

      if (typeof nanoBridge.sweepReceivableBlocks === "function") {
        nanoBridge.sweepReceivableBlocks().catch(() => {});
      }

      sendJson(res, 200, {
        ok: true,
        walletAddress: nanoBridge.getActiveWalletAddress?.() || "",
        hasNodeSeed: Boolean(nanoBridge.hasNodeSeed?.()),
        rpcConfig: updatedRpc
      });
      return true;
    }

    if (req.method === "POST" && pathname === "/api/nano/wallet/init") {
      const body = await readJsonBody(req);
      const cleanSeed = String(body.seed || "").trim().toUpperCase();
      const cleanPass = String(body.passphrase || "");

      if (!NANO_SEED_HEX_REGEX.test(cleanSeed)) {
        throw new HttpError(
          400,
          "La semilla o clave privada Nano debe tener exactamente 64 caracteres hexadecimales."
        );
      }
      if (cleanPass.trim().length < 8) {
        throw new HttpError(400, "La contraseña del keystore debe tener al menos 8 caracteres visibles.");
      }

      const targetKeystorePath =
        nanoBridge?.keystorePath ||
        path.resolve(paths.absData || config?.storage?.dataDir || "./data", "nano-keystore.json");
      const accountIndex = Number.isInteger(config?.nano?.accountIndex) ? config.nano.accountIndex : 0;

      try {
        saveEncryptedKeystore(targetKeystorePath, cleanSeed, cleanPass);
        process.env.PTQVI_KEYSTORE_PASS = cleanPass;
        if (typeof nanoBridge?.setKeystorePassphrase === "function") {
          nanoBridge.setKeystorePassphrase(cleanPass);
        }

        const { address } = deriveNanoAccount(cleanSeed, accountIndex);
        cachedNanoHealthAt = 0;

        if (typeof nanoBridge?.sweepReceivableBlocks === "function") {
          nanoBridge.sweepReceivableBlocks().catch(() => {});
        }

        sendJson(res, 200, {
          ok: true,
          address,
          hasNodeSeed: true
        });
      } catch (err) {
        throw new HttpError(400, err.message);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/nano/settle") {
      const txs = paymentEngine?.settlePendingChunks
        ? await paymentEngine.settlePendingChunks()
        : [];
      cachedNanoHealthAt = 0;
      sendJson(res, 200, { ok: true, settledCount: txs.length, transactions: txs });
      return true;
    }

    if (req.method === "POST" && pathname === "/api/nano/pocket") {
      const pocketed = nanoBridge?.sweepReceivableBlocks
        ? await nanoBridge.sweepReceivableBlocks()
        : 0;
      cachedNanoHealthAt = 0;
      sendJson(res, 200, { ok: true, pocketedCount: pocketed });
      return true;
    }

    if (req.method === "POST" && pathname === "/api/trust/register") {
      if (!trustVerifier) throw new HttpError(503, "Verificador PGP no inicializado.");
      const body = await readJsonBody(req);
      if (!body.publicKeyArmored) {
        throw new HttpError(400, "El campo 'publicKeyArmored' es obligatorio.");
      }

      try {
        const identity = await trustVerifier.registerPublicKey(body.publicKeyArmored, {
          alias: String(body.alias || "").trim(),
          initialRole: body.initialRole
        });
        sendJson(res, 200, { ok: true, identity });
      } catch (err) {
        throw new HttpError(400, err.message);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/trust/endorse") {
      if (!trustVerifier) throw new HttpError(503, "Verificador PGP no inicializado.");
      const body = await readJsonBody(req);
      try {
        const result = await trustVerifier.submitMingueroEndorsement(body);
        sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        throw new HttpError(400, err.message);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/trust/mita") {
      if (!trustVerifier) throw new HttpError(503, "Verificador PGP no inicializado.");
      const body = await readJsonBody(req);
      const cleanFingerprint = String(body.pgpFingerprint || "").replace(/\s+/g, "").toUpperCase();
      if (!/^[A-F0-9]{40}$/.test(cleanFingerprint)) {
        throw new HttpError(400, "Huella PGP inválida: se requieren 40 caracteres hexadecimales.");
      }

      try {
        const record = trustVerifier.assignMitaSentence(cleanFingerprint, {
          reason: body.reason,
          requiredChunks16KB: Math.max(1, Math.floor(Number(body.requiredChunks16KB) || 65536)),
          targetInfoHashes: Array.isArray(body.targetInfoHashes) ? body.targetInfoHashes : []
        });
        sendJson(res, 200, { ok: true, record });
      } catch (err) {
        throw new HttpError(400, err.message);
      }
      return true;
    }

    return false;
  }

  return {
    handlePublicGovernanceRoutes,
    handleAdminGovernanceRoutes
  };
}
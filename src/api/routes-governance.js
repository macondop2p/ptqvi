/* ============================================================================
   PTQVI NODE — RUTAS DE GOBERNANZA, ESTADO PÚBLICO, NANO RPC Y PGP
   Ubicación: src/api/routes-governance.js
   ============================================================================ */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const RAW_PER_XNO = 1000000000000000000000000000000n;
const HEALTH_CACHE_OK_TTL_MS = 15000;
const HEALTH_CACHE_ERR_TTL_MS = 3000;
const HEX_64_REGEX = /^[a-fA-F0-9]{64}$/;
const HEX_40_REGEX = /^[A-F0-9]{40}$/;

export class HttpError extends Error {
  constructor(statusCode, message, details = null) {
    super(message);
    this.name = "HttpError";
    this.statusCode = statusCode;
    this.details = details;
  }
}

/**
 * Convierte una cadena de raw (10^-30 XNO) a Number con 11 decimales exactos (deci-CHK)
 * usando aritmética BigInt pura para evitar desbordamiento de IEEE-754.
 */
export function rawToExactXnoNumber(rawString) {
  try {
    const clean = String(rawString ?? "0").trim();
    if (!/^\d+$/.test(clean) || clean === "0") return 0;
    const raw = BigInt(clean);
    const whole = raw / RAW_PER_XNO;
    const frac = (raw % RAW_PER_XNO).toString().padStart(30, "0").slice(0, 11);
    return Number(`${whole}.${frac}`);
  } catch {
    return 0;
  }
}

/**
 * Sanitiza la configuración RPC antes de exponerla en endpoints públicos (/api/status)
 * para nunca filtrar apiKey ni secretos operativos.
 */
export function sanitizePublicRpcConfig(rpcConfig = {}) {
  return {
    rpcUrl: String(rpcConfig?.rpcUrl || ""),
    fallbackRpcUrls: Array.isArray(rpcConfig?.fallbackRpcUrls)
      ? rpcConfig.fallbackRpcUrls.map(String)
      : [],
    localPowOnly: Boolean(rpcConfig?.localPowOnly),
    hasApiKey: Boolean(rpcConfig?.apiKey && String(rpcConfig.apiKey).trim().length > 0)
  };
}

function sendJson(res, statusCode, payload) {
  if (res.headersSent) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 1024 * 512) {
  if (req.body && typeof req.body === "object") return req.body;
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new HttpError(413, "El cuerpo de la petición excede el límite permitido."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new HttpError(400, "JSON malformado en el cuerpo de la petición."));
      }
    });
    req.on("error", (err) => reject(new HttpError(400, err.message || "Error leyendo cuerpo HTTP.")));
  });
}

function resolveNumericShare(candidate, fallback) {
  if (candidate === null || candidate === undefined || candidate === "") return fallback;
  const parsed = Number(candidate);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : fallback;
}

/**
 * Crea los manejadores de rutas públicas y administrativas de gobernanza.
 */
export function createGovernanceRoutesHandler(deps = {}) {
  const {
    config = {},
    dataDir = config?.storage?.dataDir || path.resolve(process.cwd(), "data"),
    nodeName = config.nodeName || "PTQVI-BASTION-LOCAL",
    startedAt = Date.now(),
    trackerServer = null,
    seederEngine = null,
    nanoBridge = null,
    trustVerifier = null,
    payoutEngine = null
  } = deps;

  const healthCacheByWallet = new Map();
  const inFlightHealthByWallet = new Map();

  function invalidateHealthCache() {
    healthCacheByWallet.clear();
    inFlightHealthByWallet.clear();
  }

  function resolveActiveWalletAddress() {
    return String(
      (typeof nanoBridge?.getActiveWalletAddress === "function" ? nanoBridge.getActiveWalletAddress() : "") ||
      (typeof nanoBridge?.getWalletAddress === "function" ? nanoBridge.getWalletAddress() : "") ||
      config?.nano?.walletAddress ||
      ""
    ).trim();
  }

  function resolveHasNodeSeed() {
    return typeof nanoBridge?.hasNodeSeed === "function" ? Boolean(nanoBridge.hasNodeSeed()) : false;
  }

  async function queryNanoHealth(walletAddress) {
    const addr = String(walletAddress || "").trim();
    const cacheKey = addr || "__no_wallet__";
    const now = Date.now();
    const cached = healthCacheByWallet.get(cacheKey);

    if (cached && now - cached.checkedAt < cached.ttlMs) {
      return cached.value;
    }

    if (inFlightHealthByWallet.has(cacheKey)) {
      return inFlightHealthByWallet.get(cacheKey);
    }

    const probePromise = (async () => {
      const rpcConfig = typeof nanoBridge?.getRpcConfig === "function"
        ? nanoBridge.getRpcConfig()
        : (config.nano || {});

      const baseResult = {
        walletAddress: addr,
        connected: false,
        blocksChecked: 0,
        blocksUnchecked: 0,
        balanceRaw: "0",
        balanceXno: 0,
        receivableRaw: "0",
        receivableXno: 0,
        rpcConfig: sanitizePublicRpcConfig(rpcConfig)
      };

      if (!nanoBridge || typeof nanoBridge.callRpc !== "function") {
        healthCacheByWallet.set(cacheKey, {
          value: baseResult,
          checkedAt: Date.now(),
          ttlMs: HEALTH_CACHE_ERR_TTL_MS
        });
        return baseResult;
      }

      try {
        const blockCountRes = await nanoBridge.callRpc({ action: "block_count" });
        baseResult.connected = Boolean(blockCountRes && (blockCountRes.count || blockCountRes.checked));
        baseResult.blocksChecked = Number(blockCountRes?.count || blockCountRes?.checked || 0);
        baseResult.blocksUnchecked = Number(blockCountRes?.unchecked || 0);

        if (addr) {
          const [acctRes, recvRes] = await Promise.allSettled([
            nanoBridge.callRpc({ action: "account_info", account: addr, pending: "true" }),
            nanoBridge.callRpc({ action: "receivable", account: addr, count: "20", threshold: "1" })
          ]);

          if (acctRes.status === "fulfilled" && acctRes.value && !acctRes.value.error) {
            const balRaw = String(acctRes.value.balance || "0");
            const pendRaw = String(acctRes.value.pending || acctRes.value.receivable || "0");
            baseResult.balanceRaw = balRaw;
            baseResult.balanceXno = rawToExactXnoNumber(balRaw);
            baseResult.receivableRaw = pendRaw;
            baseResult.receivableXno = rawToExactXnoNumber(pendRaw);
          }

          if (recvRes.status === "fulfilled" && recvRes.value?.blocks && typeof recvRes.value.blocks === "object") {
            let sumPending = 0n;
            for (const val of Object.values(recvRes.value.blocks)) {
              const rawAmt = typeof val === "object" ? val.amount : val;
              if (/^\d+$/.test(String(rawAmt || ""))) {
                sumPending += BigInt(String(rawAmt));
              }
            }
            if (sumPending > 0n) {
              baseResult.receivableRaw = sumPending.toString();
              baseResult.receivableXno = rawToExactXnoNumber(baseResult.receivableRaw);
            }
          }
        }

        healthCacheByWallet.set(cacheKey, {
          value: baseResult,
          checkedAt: Date.now(),
          ttlMs: baseResult.connected ? HEALTH_CACHE_OK_TTL_MS : HEALTH_CACHE_ERR_TTL_MS
        });
        return baseResult;
      } catch (err) {
        const errored = {
          ...baseResult,
          connected: false,
          rpcError: err?.message || "Error consultando nodo RPC Nano"
        };
        healthCacheByWallet.set(cacheKey, {
          value: errored,
          checkedAt: Date.now(),
          ttlMs: HEALTH_CACHE_ERR_TTL_MS
        });
        return errored;
      } finally {
        inFlightHealthByWallet.delete(cacheKey);
      }
    })();

    inFlightHealthByWallet.set(cacheKey, probePromise);
    return probePromise;
  }

  async function handlePublicGovernanceRoutes(req, res, urlObj) {
    const pathname = typeof urlObj === "string"
      ? new URL(urlObj, "http://localhost").pathname
      : (urlObj?.pathname || new URL(req.url, "http://localhost").pathname);
    const method = String(req.method || "GET").toUpperCase();

    if (method === "GET" && pathname === "/api/status") {
      const activeWallet = resolveActiveWalletAddress();
      const hasNodeSeed = resolveHasNodeSeed();
      const nanoHealth = await queryNanoHealth(activeWallet);

      const trackerStats = typeof trackerServer?.getStats === "function"
        ? trackerServer.getStats()
        : {
            running: Boolean(trackerServer),
            host: config?.tracker?.host || "0.0.0.0",
            port: Number(config?.tracker?.port || 8000),
            activeSwarms: 0,
            activePeers: 0
          };

      const p2pStats = typeof seederEngine?.getStats === "function"
        ? seederEngine.getStats()
        : {
            activeTorrents: 0,
            connectedPeers: 0,
            downloadSpeedKB: 0,
            uploadSpeedKB: 0,
            uploadSpeedMbps: 0,
            uploadedChunks16KB: 0,
            downloadedChunks16KB: 0
          };

      const pgpStats = typeof trustVerifier?.getStats === "function"
        ? trustVerifier.getStats()
        : {
            adminFingerprint: String(config?.pgp?.adminFingerprint || ""),
            totalIdentities: 0,
            minguerosCount: 0,
            alliesCount: 0,
            activeMitasCount: 0
          };

      const seederShareLicensed = resolveNumericShare(config?.economics?.seederShareLicensed, 0.4);
      const seederShareFree = resolveNumericShare(config?.economics?.seederShareFree, 0.9);

      const payload = {
        ok: true,
        nodeName,
        platform: `${process.platform}-${process.arch}`,
        uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
        tulpa: {
          stoneWebTorrent: Boolean(seederEngine),
          stoneNanoRpc: Boolean(nanoHealth.connected),
          stonePgp: Boolean(trustVerifier),
          flameBlueRouting: Boolean(trackerStats.running),
          flameYellowAllies: Number(p2pStats.connectedPeers || 0) > 0 || Number(pgpStats.alliesCount || 0) > 0,
          hasNodeSeed,
          rpcConfig: nanoHealth.rpcConfig
        },
        tracker: trackerStats,
        p2p: {
          ...p2pStats,
          seederShareLicensed,
          seederShareFree
        },
        nano: {
          ...nanoHealth,
          walletAddress: activeWallet || nanoHealth.walletAddress,
          hasNodeSeed
        },
        pgp: pgpStats
      };

      sendJson(res, 200, payload);
      return true;
    }

    if (method === "GET" && pathname === "/api/payments") {
      const receipts = typeof payoutEngine?.getPaymentHistory === "function"
        ? payoutEngine.getPaymentHistory()
        : (typeof seederEngine?.getPaymentReceipts === "function" ? seederEngine.getPaymentReceipts() : []);

      sendJson(res, 200, {
        ok: true,
        count: Array.isArray(receipts) ? receipts.length : 0,
        payments: Array.isArray(receipts) ? receipts : []
      });
      return true;
    }

    if (method === "GET" && pathname === "/api/pgp/identities") {
      const identities = typeof trustVerifier?.listIdentities === "function"
        ? trustVerifier.listIdentities()
        : [];
      sendJson(res, 200, {
        ok: true,
        count: identities.length,
        identities
      });
      return true;
    }

    return false;
  }

  async function handleAdminGovernanceRoutes(req, res, urlObj) {
    const pathname = typeof urlObj === "string"
      ? new URL(urlObj, "http://localhost").pathname
      : (urlObj?.pathname || new URL(req.url, "http://localhost").pathname);
    const method = String(req.method || "GET").toUpperCase();

    if (method === "POST" && pathname === "/api/nano/wallet/init") {
      const body = await readJsonBody(req);
      const targetKeystorePath = path.join(dataDir, "nano-keystore.json");

      if (fs.existsSync(targetKeystorePath) && body.overwrite !== true) {
        throw new HttpError(
          409,
          "Ya existe un nano-keystore.json activo. Envía 'overwrite: true' para confirmar la sustitución de la semilla."
        );
      }

      if (!nanoBridge || typeof nanoBridge.initWallet !== "function") {
        throw new HttpError(501, "El puente criptográfico Nano no soporta inicialización dinámica.");
      }

      const seedHex = body.seed
        ? String(body.seed).trim().toUpperCase()
        : crypto.randomBytes(32).toString("hex").toUpperCase();

      if (!HEX_64_REGEX.test(seedHex)) {
        throw new HttpError(400, "La semilla Nano debe tener exactamente 64 caracteres hexadecimales.");
      }

      const password = String(body.passphrase || body.password || process.env.PTQVI_KEYSTORE_PASS || "");
      const index = Number.isInteger(body.index) && body.index >= 0 ? body.index : 0;

      let walletInfo;
      try {
        walletInfo = await nanoBridge.initWallet({
          seed: seedHex,
          password,
          passphrase: password,
          index,
          keystorePath: targetKeystorePath
        });
      } catch (err) {
        throw new HttpError(400, err.message || "No se pudo inicializar la billetera Nano.");
      }

      invalidateHealthCache();
      const resolvedAddress = walletInfo?.address || walletInfo?.walletAddress || resolveActiveWalletAddress();

      sendJson(res, 200, {
        ok: true,
        address: resolvedAddress,
        walletAddress: resolvedAddress,
        hasNodeSeed: true,
        index: walletInfo?.index ?? index,
        keystoreSaved: true
      });
      return true;
    }

    if (method === "POST" && pathname === "/api/nano/config") {
      const body = await readJsonBody(req);
      const updateFn = nanoBridge?.updateRpcConfig || nanoBridge?.setRpcConfig;
      if (!nanoBridge || typeof updateFn !== "function") {
        throw new HttpError(501, "El puente Nano no soporta actualización dinámica de configuración RPC.");
      }
      const updated = updateFn.call(nanoBridge, {
        rpcUrl: body.rpcUrl,
        apiKey: body.apiKey,
        fallbackRpcUrls: body.fallbackRpcUrls,
        localPowOnly: body.localPowOnly
      });
      invalidateHealthCache();
      sendJson(res, 200, {
        ok: true,
        rpcConfig: sanitizePublicRpcConfig(updated)
      });
      return true;
    }

    if (method === "POST" && pathname === "/api/nano/pocket") {
      const pocketFn = nanoBridge?.pocketReceivable || nanoBridge?.sweepReceivableBlocks;
      if (!nanoBridge || typeof pocketFn !== "function") {
        throw new HttpError(501, "Función de embolsado no disponible en nanoBridge.");
      }
      const result = await pocketFn.call(nanoBridge);
      invalidateHealthCache();
      const payload = typeof result === "object" && result !== null ? result : { pocketedCount: result };
      sendJson(res, 200, { ok: true, ...payload });
      return true;
    }

    if (method === "POST" && pathname === "/api/nano/settle") {
      const settleFn = payoutEngine?.flushSettlements || payoutEngine?.settlePendingChunks;
      if (!payoutEngine || typeof settleFn !== "function") {
        throw new HttpError(501, "Motor de liquidación no disponible.");
      }
      const settled = await settleFn.call(payoutEngine);
      invalidateHealthCache();
      sendJson(res, 200, { ok: true, settled });
      return true;
    }

    if (method === "POST" && pathname === "/api/pgp/identities") {
      const body = await readJsonBody(req);
      if (!trustVerifier || typeof trustVerifier.registerPublicKey !== "function") {
        throw new HttpError(501, "Verificador PGP no inicializado.");
      }
      const armoredKey = String(body.armoredKey || body.publicKey || body.publicKeyArmored || "").trim();
      if (!armoredKey) {
        throw new HttpError(400, "Se requiere 'armoredKey' en formato PGP ASCII Armored.");
      }
      try {
        const record = await trustVerifier.registerPublicKey(armoredKey, {
          role: body.role || body.initialRole || "VIEWER",
          alias: body.alias || "",
          walletAddress: body.walletAddress || ""
        });
        sendJson(res, 200, { ok: true, identity: record });
      } catch (err) {
        throw new HttpError(400, err.message);
      }
      return true;
    }

    if (method === "POST" && pathname === "/api/pgp/revoke") {
      const body = await readJsonBody(req);
      if (!trustVerifier || typeof trustVerifier.revokeFingerprint !== "function") {
        throw new HttpError(501, "Verificador PGP no soporta revocación.");
      }
      const fingerprint = String(body.fingerprint || "").trim().toUpperCase();
      if (!HEX_40_REGEX.test(fingerprint)) {
        throw new HttpError(400, "Huella PGP inválida (debe tener 40 caracteres hexadecimales).");
      }
      const reason = String(body.reason || "Revocación administrativa").trim();
      try {
        const result = await trustVerifier.revokeFingerprint(fingerprint, reason);
        sendJson(res, 200, { ok: true, fingerprint, revoked: true, result });
      } catch (err) {
        throw new HttpError(400, err.message);
      }
      return true;
    }

    if (method === "POST" && pathname === "/api/pgp/minguero") {
      const body = await readJsonBody(req);
      if (!trustVerifier || typeof trustVerifier.grantMingueroEndorsement !== "function") {
        throw new HttpError(501, "Verificador PGP no soporta avales de Mingueros.");
      }
      try {
        const result = await trustVerifier.grantMingueroEndorsement(body);
        sendJson(res, 200, { ok: true, result });
      } catch (err) {
        throw new HttpError(400, err.message);
      }
      return true;
    }

    if (method === "POST" && pathname === "/api/pgp/mita") {
      const body = await readJsonBody(req);
      if (!trustVerifier || typeof trustVerifier.recordMitaContribution !== "function") {
        throw new HttpError(501, "Verificador PGP no soporta cuotas de La Mita.");
      }
      try {
        const result = await trustVerifier.recordMitaContribution(body);
        sendJson(res, 200, { ok: true, result });
      } catch (err) {
        throw new HttpError(400, err.message);
      }
      return true;
    }

    return false;
  }

  return {
    handlePublicGovernanceRoutes,
    handleAdminGovernanceRoutes,
    queryNanoHealth,
    rawToExactXnoNumber,
    sanitizePublicRpcConfig
  };
}

export const createGovernanceRoutes = createGovernanceRoutesHandler;
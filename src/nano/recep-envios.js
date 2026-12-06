/* ========================================================================
   PTQVI NODE — PUENTE ON-CHAIN NANO (RPC GRATUITO + POW LOCAL + AUTO-RECEIVE)
   ubicacion: src/nano/recep-envios.js
   ======================================================================== */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import * as nanocurrency from "nanocurrency";
import {
  deriveNanoAccount,
  isStrictNanoAddress,
  normalizeNanoAddress
} from "./wallet.js";

const ZERO_FRONTIER = "0000000000000000000000000000000000000000000000000000000000000000";
const DEFAULT_REPRESENTATIVE = "nano_1natrium1o3z5519ifou7xii8crpxpk8y65qmkih8e8bpsjri651oza8imdd";
const WORK_THRESHOLD_SEND = "fffffff800000000";
const WORK_THRESHOLD_RECEIVE = "fffffe0000000000";
const HEX_64_REGEX = /^[0-9A-F]{64}$/;
const WORK_16_REGEX = /^[0-9A-Fa-f]{16}$/;
const MAX_TRACKED_RECEIVES = 5000;
const LOGICAL_RPC_ERROR_REGEX =
  /account not found|bad account|invalid block|insufficient balance|unreceivable|old block|fork|block not found/i;

export const PUBLIC_RPC_FALLBACKS = Object.freeze([
  "https://rpc.nano.to",
  "https://rainstorm.city/api",
  "https://nodes.nanolify.com/0",
  "https://nano.app/api/rpc"
]);

function isLocalEndpoint(url) {
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?/i.test(String(url || ""));
}

/**
 * Convierte un monto decimal XNO (string o number) a BigInt RAW exacto (1 XNO = 10^30 RAW)
 * sin pérdida de precisión IEEE-754 incluso en notación científica.
 */
export function xnoToRawBigInt(montoXNO) {
  if (montoXNO === null || montoXNO === undefined) return 0n;
  const str = String(montoXNO).trim();
  if (!str) return 0n;

  const sciMatch = str.match(/^(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/);
  if (sciMatch) {
    const intDigits = sciMatch[1];
    const fracDigits = sciMatch[2] || "";
    const exp = Number.parseInt(sciMatch[3], 10);
    if (!Number.isSafeInteger(exp)) return 0n;

    const allDigits = intDigits + fracDigits;
    const shift = exp - fracDigits.length + 30;
    if (shift >= 0) {
      return BigInt(allDigits + "0".repeat(shift));
    }
    const cutIndex = allDigits.length + shift;
    if (cutIndex <= 0) return 0n;
    return BigInt(allDigits.slice(0, cutIndex));
  }

  if (!/^\d+(\.\d+)?$/.test(str)) return 0n;
  const [entero, decimal = ""] = str.split(".");
  return BigInt(entero + decimal.padEnd(30, "0").slice(0, 30));
}

export function rawToXnoNumber(rawStr, decimals = 10) {
  try {
    const raw = BigInt(String(rawStr || "0"));
    if (raw <= 0n) return 0;
    const padded = raw.toString().padStart(31, "0");
    const intPart = padded.slice(0, -30);
    const fracPart = padded.slice(-30);
    return Number(Number(`${intPart}.${fracPart}`).toFixed(decimals));
  } catch {
    return 0;
  }
}

/**
 * Cifra y guarda una semilla Nano (64 hex) en disco usando AES-256-GCM + PBKDF2 de forma atómica.
 */
export function saveEncryptedKeystore(keystorePath, seedHex, passphrase) {
  const cleanSeed = String(seedHex || "").trim().toUpperCase();
  if (!HEX_64_REGEX.test(cleanSeed)) {
    throw new Error("La semilla Nano para el keystore del nodo debe tener 64 caracteres hexadecimales.");
  }
  const cleanPass = String(passphrase || "");
  if (cleanPass.trim().length < 8) {
    throw new Error("La contraseña del keystore debe tener al menos 8 caracteres visibles.");
  }

  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.pbkdf2Sync(cleanPass, salt, 100000, 32, "sha256");
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);

  const encrypted = Buffer.concat([cipher.update(cleanSeed, "utf-8"), cipher.final()]);
  const authTag = cipher.getAuthTag();

  const dir = path.dirname(keystorePath);
  fs.mkdirSync(dir, { recursive: true });

  const tmpPath = `${keystorePath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const serialized = JSON.stringify(
    {
      version: 1,
      cipher: "aes-256-gcm",
      salt: salt.toString("hex"),
      iv: iv.toString("hex"),
      authTag: authTag.toString("hex"),
      ciphertext: encrypted.toString("hex")
    },
    null,
    2
  );

  try {
    fs.writeFileSync(tmpPath, serialized, { encoding: "utf-8", mode: 0o600 });
    try {
      fs.renameSync(tmpPath, keystorePath);
    } catch (renameErr) {
      if (process.platform === "win32" && (renameErr.code === "EPERM" || renameErr.code === "EBUSY")) {
        fs.copyFileSync(tmpPath, keystorePath);
      } else {
        throw renameErr;
      }
    }
  } finally {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignorar si ya fue renombrado
      }
    }
  }
}

/**
 * Lee la semilla desde variable de entorno PTQVI_NANO_SEED o desde el keystore cifrado en disco.
 */
export function loadNodeSeed({ keystorePath, passphrase = "" } = {}) {
  const envSeed = String(process.env.PTQVI_NANO_SEED || "").trim().toUpperCase();
  if (HEX_64_REGEX.test(envSeed)) {
    return envSeed;
  }

  if (!keystorePath || !fs.existsSync(keystorePath)) {
    throw new Error("No se encontró semilla Nano en PTQVI_NANO_SEED ni en el keystore del nodo.");
  }

  const rawJson = fs.readFileSync(keystorePath, "utf-8").replace(/^\uFEFF/, "");
  const payload = JSON.parse(rawJson);
  if (!payload?.salt || !payload?.iv || !payload?.authTag || !payload?.ciphertext) {
    throw new Error("Estructura de nano-keystore.json inválida o incompleta.");
  }

  const salt = Buffer.from(payload.salt, "hex");
  const iv = Buffer.from(payload.iv, "hex");
  const authTag = Buffer.from(payload.authTag, "hex");
  const ciphertext = Buffer.from(payload.ciphertext, "hex");

  const key = crypto.pbkdf2Sync(String(passphrase), salt, 100000, 32, "sha256");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf-8");
  if (!HEX_64_REGEX.test(decrypted)) {
    throw new Error("Keystore corrupto o passphrase incorrecta.");
  }
  return decrypted;
}

/**
 * Crea el cliente RPC y gestor de transacciones on-chain para el demonio PTQVI.
 * Genera Proof-of-Work localmente por defecto e incluye circuit-breaker ante HTTP 429.
 */
export function createPtqviNanoBridge({ config = {}, dataDir = "./data" } = {}) {
  const events = new EventEmitter();
  const keystorePath = path.resolve(dataDir, "nano-keystore.json");
  const accountIndex = Number.isInteger(config?.nano?.accountIndex) ? config.nano.accountIndex : 0;

  let primaryRpc = String(config?.nano?.rpcUrl || "https://rpc.nano.to").trim();
  let apiKey = String(process.env.PTQVI_NANO_RPC_KEY || config?.nano?.apiKey || "").trim();
  let runtimePassphrase = String(process.env.PTQVI_KEYSTORE_PASS || config?.nano?.passphrase || "");
  let localPowOnly = config?.nano?.localPowOnly !== false;

  const remoteTimeoutMs = Number(config?.nano?.rpcTimeoutMs) || 5000;
  const localTimeoutMs = Number(config?.nano?.localRpcTimeoutMs) || 2000;
  const rateLimitCooldownMs = Number(config?.nano?.rateLimitCooldownMs) || 60000;

  let txQueue = Promise.resolve();
  let sweepInFlight = false;
  let watchOnlyNotified = false;
  let lockedKeystoreNotified = false;
  const processedReceiveHashes = new Set();
  const rateLimitedUntil = new Map();
  const last429WarnAt = new Map();
  let pocketPollTimer = null;

  function getOrderedEndpoints() {
    const customFallbacks = Array.isArray(config?.nano?.fallbackRpcUrls)
      ? config.nano.fallbackRpcUrls
      : PUBLIC_RPC_FALLBACKS;
    const fallbackEndpoints = config?.nano?.disablePublicFallback ? [] : customFallbacks;
    return Array.from(
      new Set([primaryRpc, ...fallbackEndpoints].map((u) => String(u || "").trim()).filter(Boolean))
    );
  }

  function getActivePassphrase() {
    return String(process.env.PTQVI_KEYSTORE_PASS || runtimePassphrase || "");
  }

  function setKeystorePassphrase(nextPassphrase) {
    runtimePassphrase = String(nextPassphrase || "");
    lockedKeystoreNotified = false;
  }

  function setRpcConfig({ rpcUrl, apiKey: nextKey, localPowOnly: nextLocalPow } = {}) {
    if (typeof rpcUrl === "string" && rpcUrl.trim()) {
      primaryRpc = rpcUrl.trim();
      rateLimitedUntil.delete(primaryRpc);
      last429WarnAt.delete(primaryRpc);
    }
    if (typeof nextKey === "string") {
      apiKey = nextKey.trim();
      rateLimitedUntil.clear();
      last429WarnAt.clear();
    }
    if (typeof nextLocalPow === "boolean") {
      localPowOnly = nextLocalPow;
    }
    return getRpcConfig();
  }

  function getRpcConfig() {
    return {
      primaryRpc,
      hasApiKey: Boolean(apiKey),
      localPowOnly,
      fallbackCount: getOrderedEndpoints().length
    };
  }

  function rememberReceiveHash(hash) {
    if (processedReceiveHashes.size >= MAX_TRACKED_RECEIVES) {
      const oldest = processedReceiveHashes.values().next().value;
      if (oldest) processedReceiveHashes.delete(oldest);
    }
    processedReceiveHashes.add(hash);
  }

  function hasNodeSeed() {
    const envSeed = String(process.env.PTQVI_NANO_SEED || "").trim().toUpperCase();
    if (HEX_64_REGEX.test(envSeed)) return true;
    return Boolean(keystorePath && fs.existsSync(keystorePath));
  }

  function isKeystoreUnlocked() {
    if (!hasNodeSeed()) return false;
    try {
      loadNodeSeed({ keystorePath, passphrase: getActivePassphrase() });
      return true;
    } catch {
      return false;
    }
  }

  function getActiveWalletAddress() {
    const configured = normalizeNanoAddress(config?.nano?.nodeWalletAddress);
    const hasValidConfig = isStrictNanoAddress(configured);

    try {
      const seed = loadNodeSeed({ keystorePath, passphrase: getActivePassphrase() });
      const derived = deriveNanoAccount(seed, accountIndex).address;
      if (hasValidConfig && configured !== derived) {
        console.warn(
          `[PTQVI NANO] config.nano.nodeWalletAddress (${configured}) difiere del keystore (${derived}). Se usa el keystore.`
        );
      }
      return derived;
    } catch {
      return hasValidConfig ? configured : "";
    }
  }

  function resolveRepresentative(candidate) {
    const normalized = normalizeNanoAddress(candidate);
    return isStrictNanoAddress(normalized) ? normalized : DEFAULT_REPRESENTATIVE;
  }

  async function generateBlockWork(targetHash, difficulty = WORK_THRESHOLD_RECEIVE) {
    const cleanTarget = String(targetHash || "").trim().toUpperCase();
    if (!HEX_64_REGEX.test(cleanTarget)) {
      throw new Error("Hash objetivo inválido para calcular PoW (se requieren 64 hex).");
    }

    if (!localPowOnly) {
      try {
        const workResp = await callRpc("work_generate", {
          hash: cleanTarget,
          difficulty
        });
        const rpcWork = String(workResp?.work || "").trim();
        if (WORK_16_REGEX.test(rpcWork)) {
          return rpcWork;
        }
      } catch (err) {
        console.warn(
          `[PTQVI NANO-POW] RPC sin disponibilidad para PoW (${err.message}). Calculando en CPU local...`
        );
      }
    }

    const t0 = Date.now();
    const localWork = await nanocurrency.computeWork(cleanTarget, {
      workThreshold: difficulty
    });
    const cleanWork = String(localWork || "").trim();

    if (
      !WORK_16_REGEX.test(cleanWork) ||
      !nanocurrency.validateWork({ blockHash: cleanTarget, work: cleanWork, threshold: difficulty })
    ) {
      throw new Error("El PoW generado localmente no superó el umbral de dificultad requerido.");
    }

    console.log(
      `[PTQVI NANO-POW] ✔ PoW local generado en ${Date.now() - t0} ms (${cleanWork} | umbral ${difficulty})`
    );
    return cleanWork;
  }

  async function callRpc(action, params = {}) {
    let lastError = null;
    const allEndpoints = getOrderedEndpoints();
    const now = Date.now();

    const availableEndpoints = allEndpoints.filter((ep) => (rateLimitedUntil.get(ep) || 0) <= now);
    const endpointsToTry = availableEndpoints.length > 0 ? availableEndpoints : allEndpoints;

    for (const endpoint of endpointsToTry) {
      // Guardia dinámica: si una petición paralela acaba de marcar 429 en este endpoint, saltarlo sin hacer fetch
      if ((rateLimitedUntil.get(endpoint) || 0) > Date.now() && endpointsToTry.length > 1) {
        continue;
      }

      const isLocal = isLocalEndpoint(endpoint);
      const timeoutMs = isLocal ? localTimeoutMs : remoteTimeoutMs;
      const attachApiKey = Boolean(apiKey) && (/nano\.to/i.test(endpoint) || endpoint === primaryRpc);
      const t0 = Date.now();

      try {
        const headers = { "Content-Type": "application/json" };
        if (attachApiKey) {
          headers["Authorization"] = `Bearer ${apiKey}`;
        }

        const res = await fetch(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify({
            action,
            ...(attachApiKey ? { key: apiKey } : {}),
            ...params
          }),
          signal: AbortSignal.timeout(timeoutMs)
        });

        if (!res.ok) {
          const httpErr = new Error(`HTTP ${res.status} (${res.statusText || "error"})`);
          httpErr.statusCode = responseStatusOr429(res.status);
          throw httpErr;
        }

        const data = await res.json();
        if (data.error) {
          const rpcErr = new Error(data.error);
          if (LOGICAL_RPC_ERROR_REGEX.test(data.error)) {
            rpcErr.isLogicalRpcError = true;
          }
          throw rpcErr;
        }

        rateLimitedUntil.delete(endpoint);
        last429WarnAt.delete(endpoint);

        if (action === "block_info" || action === "process") {
          console.log(`[PTQVI NANO-RPC] ${action} OK en ${Date.now() - t0} ms via ${endpoint}`);
        }
        return data;
      } catch (err) {
        lastError = err;
        const elapsed = Date.now() - t0;

        if (err?.statusCode === 429 || /HTTP 429/i.test(err.message)) {
          const failNow = Date.now();
          rateLimitedUntil.set(endpoint, failNow + rateLimitCooldownMs);

          const prevWarn = last429WarnAt.get(endpoint) || 0;
          if (failNow - prevWarn >= rateLimitCooldownMs) {
            last429WarnAt.set(endpoint, failNow);
            console.warn(
              `[PTQVI NANO-RPC] Rate-limit 429 en ${endpoint}. Enfriando ${Math.round(rateLimitCooldownMs / 1000)}s y usando respaldo...`
            );
          }
          continue;
        }

        if (!isLocal && !err?.isLogicalRpcError) {
          console.warn(
            `[PTQVI NANO-RPC] ${action} falló en ${endpoint} (${elapsed} ms): ${err.message}`
          );
        }
        if (err?.isLogicalRpcError) break;
      }
    }

    throw new Error(`Fallo en nodos RPC Nano (${action}): ${lastError?.message || "sin respuesta"}`);
  }

  function responseStatusOr429(status) {
    return Number(status) || 500;
  }

  function sendNano(toAddress, amountXno) {
    const task = async () => {
      const recipient = normalizeNanoAddress(toAddress);
      if (!isStrictNanoAddress(recipient)) {
        throw new Error(`Dirección Nano destino inválida: ${recipient}`);
      }

      const rawAmount = xnoToRawBigInt(amountXno);
      if (rawAmount <= 0n) {
        throw new Error("El monto a enviar debe ser mayor a 0 XNO.");
      }

      const seed = loadNodeSeed({ keystorePath, passphrase: getActivePassphrase() });
      const { secretKey, address: fromAddress } = deriveNanoAccount(seed, accountIndex);

      if (recipient === fromAddress) {
        throw new Error("No se permite auto-envío de XNO a la misma cuenta del nodo.");
      }

      const accountInfo = await callRpc("account_info", {
        account: fromAddress,
        representative: true
      });

      const frontier = String(accountInfo?.frontier || "").trim().toUpperCase();
      if (!HEX_64_REGEX.test(frontier) || frontier === ZERO_FRONTIER) {
        throw new Error("La cuenta del nodo aún no está abierta en la red (frontier inexistente).");
      }

      const currentBalanceRaw = BigInt(accountInfo.balance || "0");
      if (currentBalanceRaw < rawAmount) {
        throw new Error(
          `Saldo insuficiente en nodo PTQVI (${rawToXnoNumber(currentBalanceRaw, 10)} XNO < ${amountXno} XNO)`
        );
      }

      const newBalanceRaw = (currentBalanceRaw - rawAmount).toString();
      const workHex = await generateBlockWork(frontier, WORK_THRESHOLD_SEND);

      const { hash, block } = nanocurrency.createBlock(secretKey, {
        balance: newBalanceRaw,
        link: recipient,
        previous: frontier,
        representative: resolveRepresentative(accountInfo.representative),
        work: workHex
      });

      const processResp = await callRpc("process", {
        json_block: "true",
        subtype: "send",
        block
      });

      const txHash = String(processResp?.hash || hash).toUpperCase();
      events.emit("tx:sent", { txHash, fromAddress, toAddress: recipient, amountXno });
      return { txHash, address: recipient, amountXno };
    };

    const queued = txQueue.then(task, task);
    txQueue = queued.catch(() => {});
    return queued;
  }

  async function executeOnChainBatch(recipients = []) {
    const settled = [];
    for (const item of recipients) {
      try {
        const res = await sendNano(item.address, item.amountXno);
        settled.push({
          role: item.role,
          peerId: item.peerId || "",
          address: res.address,
          amountXno: res.amountXno,
          txHash: res.txHash
        });
      } catch (err) {
        events.emit("tx:error", { recipient: item.address, error: err.message });
      }
    }
    return settled;
  }

  async function verifyOnChainReceipt(txHash, expectedRecipient = "", { minAmountXno = 0 } = {}) {
    const cleanHash = String(txHash || "").trim().toUpperCase();
    if (!HEX_64_REGEX.test(cleanHash)) {
      return { verified: false, amountXno: 0, reason: "Formato txHash inválido (64 hex)." };
    }

    try {
      const info = await callRpc("block_info", { json_block: "true", hash: cleanHash });
      if (!info) {
        return { verified: false, amountXno: 0, reason: "Respuesta vacía de block_info." };
      }

      if (info.confirmed === false || String(info.confirmed).toLowerCase() === "false") {
        return { verified: false, amountXno: 0, reason: "Bloque aún sin confirmar/cementar en RPC." };
      }

      let contents = info.contents;
      if (typeof contents === "string") {
        try {
          contents = JSON.parse(contents);
        } catch {
          contents = {};
        }
      }

      const subtype = String(info.subtype || contents?.subtype || contents?.type || "").toLowerCase();
      if (subtype !== "send") {
        return {
          verified: false,
          amountXno: 0,
          reason: `Subtipo de bloque inválido (${subtype || "desconocido"}, se esperaba send).`
        };
      }

      let linkAccount = normalizeNanoAddress(contents?.link_as_account);
      if (!linkAccount && HEX_64_REGEX.test(String(contents?.link || "").toUpperCase())) {
        try {
          linkAccount = normalizeNanoAddress(
            nanocurrency.deriveAddress(String(contents.link).toUpperCase(), { useNanoPrefix: true })
          );
        } catch {
          linkAccount = "";
        }
      }

      const expectedNorm = normalizeNanoAddress(expectedRecipient);
      if (expectedNorm && linkAccount !== expectedNorm) {
        return {
          verified: false,
          amountXno: 0,
          reason: `Destinatario no coincide (${linkAccount || "vacío"} != ${expectedNorm}).`
        };
      }

      const amountRaw = BigInt(String(info.amount || "0"));
      const minRaw = xnoToRawBigInt(minAmountXno);
      const amountXno = rawToXnoNumber(amountRaw, 10);

      if (amountRaw <= 0n || (minRaw > 0n && amountRaw < minRaw)) {
        return {
          verified: false,
          amountXno,
          reason: `Monto insuficiente (${amountXno} XNO < ${minAmountXno} XNO).`
        };
      }

      console.log(
        `[PTQVI NANO-RPC] ✔ TX ${cleanHash.slice(0, 14)}... verificada (${amountXno} XNO → ${linkAccount.slice(0, 14)}...)`
      );

      return {
        verified: true,
        amountXno,
        amountRaw: amountRaw.toString(),
        sender: normalizeNanoAddress(info.block_account || contents?.account),
        recipient: linkAccount,
        reason: "OK"
      };
    } catch (err) {
      return {
        verified: false,
        amountXno: 0,
        reason: err?.message || "Error consultando block_info en RPC."
      };
    }
  }

  function pocketPendingBlock(sendHash, amountRaw) {
    const cleanHash = String(sendHash || "").trim().toUpperCase();
    let amountBig = 0n;
    try {
      amountBig = BigInt(String(amountRaw || "0"));
    } catch {
      amountBig = 0n;
    }

    if (!HEX_64_REGEX.test(cleanHash) || amountBig <= 0n || processedReceiveHashes.has(cleanHash)) {
      return Promise.resolve(null);
    }

    if (!hasNodeSeed()) {
      if (!watchOnlyNotified) {
        watchOnlyNotified = true;
        console.warn(
          "[PTQVI NANO] Modo watch-only activo (sin PTQVI_NANO_SEED ni nano-keystore.json): los depósitos pendientes se embolsarán al configurar la semilla."
        );
      }
      return Promise.resolve(null);
    }

    if (!isKeystoreUnlocked()) {
      if (!lockedKeystoreNotified) {
        lockedKeystoreNotified = true;
        console.warn(
          "[PTQVI NANO] Keystore bloqueado: ingresa la passphrase en La Tulpa o PTQVI_KEYSTORE_PASS para embolsar depósitos."
        );
      }
      return Promise.resolve(null);
    }

    watchOnlyNotified = false;
    lockedKeystoreNotified = false;
    rememberReceiveHash(cleanHash);

    const task = async () => {
      try {
        const seed = loadNodeSeed({ keystorePath, passphrase: getActivePassphrase() });
        const { secretKey, publicKey, address } = deriveNanoAccount(seed, accountIndex);

        let accountInfo = null;
        let isOpenBlock = false;
        try {
          accountInfo = await callRpc("account_info", { account: address, representative: true });
          if (!accountInfo?.frontier || accountInfo.frontier === ZERO_FRONTIER) {
            isOpenBlock = true;
          }
        } catch (accErr) {
          if (/account not found/i.test(accErr?.message || "")) {
            isOpenBlock = true;
          } else {
            throw accErr;
          }
        }

        const previous = isOpenBlock
          ? ZERO_FRONTIER
          : String(accountInfo.frontier).trim().toUpperCase();
        const currentBalance = isOpenBlock ? 0n : BigInt(accountInfo.balance || "0");
        const newBalance = (currentBalance + amountBig).toString();
        const representative = resolveRepresentative(
          !isOpenBlock ? accountInfo.representative : ""
        );

        const powTarget = isOpenBlock ? publicKey : previous;
        const workHex = await generateBlockWork(powTarget, WORK_THRESHOLD_RECEIVE);

        const { hash, block } = nanocurrency.createBlock(secretKey, {
          balance: newBalance,
          link: cleanHash,
          previous,
          representative,
          work: workHex
        });

        const processResp = await callRpc("process", {
          json_block: "true",
          subtype: isOpenBlock ? "open" : "receive",
          block
        });

        const receiveHash = String(processResp?.hash || hash).toUpperCase();
        const amountXno = rawToXnoNumber(amountBig, 10);
        events.emit("tx:received", { receiveHash, sendHash: cleanHash, address, amountXno });
        return receiveHash;
      } catch (err) {
        processedReceiveHashes.delete(cleanHash);
        events.emit("tx:error", { sendHash: cleanHash, error: err.message });
        return null;
      }
    };

    const queued = txQueue.then(task, task);
    txQueue = queued.catch(() => {});
    return queued;
  }

  async function sweepReceivableBlocks() {
    if (sweepInFlight || !isKeystoreUnlocked()) return 0;

    const address = getActiveWalletAddress();
    if (!address) return 0;

    sweepInFlight = true;
    try {
      let resp = null;
      try {
        resp = await callRpc("receivable", {
          account: address,
          count: "50",
          source: true
        });
      } catch {
        resp = await callRpc("accounts_pending", {
          accounts: [address],
          count: "50",
          source: true
        });
      }

      const blocks = resp?.blocks?.[address] || resp?.blocks;
      if (!blocks || typeof blocks !== "object" || Array.isArray(blocks)) return 0;

      const entries = Object.entries(blocks);
      let pocketed = 0;
      for (const [sendHash, info] of entries) {
        const amountRaw = typeof info === "object" ? info.amount : info;
        const resHash = await pocketPendingBlock(sendHash, amountRaw);
        if (resHash) pocketed++;
      }
      return pocketed;
    } catch {
      return 0;
    } finally {
      sweepInFlight = false;
    }
  }

  function startAutoPocket(intervalMs = 30000) {
    stopAutoPocket();
    sweepReceivableBlocks().catch(() => {});
    pocketPollTimer = setInterval(() => {
      sweepReceivableBlocks().catch(() => {});
    }, intervalMs);
    pocketPollTimer.unref?.();
  }

  function stopAutoPocket() {
    if (pocketPollTimer) {
      clearInterval(pocketPollTimer);
      pocketPollTimer = null;
    }
  }

  function initWallet({ seed, passphrase = "", password = "", index = accountIndex, keystorePath: customPath = keystorePath } = {}) {
    const cleanSeed = String(seed || "").trim().toUpperCase();
    const secretPass = String(passphrase || password || "");
    if (!HEX_64_REGEX.test(cleanSeed)) {
      throw new Error("La semilla Nano debe tener exactamente 64 caracteres hexadecimales.");
    }
    if (secretPass.trim().length < 8) {
      throw new Error("La contraseña del keystore debe tener al menos 8 caracteres visibles.");
    }
    saveEncryptedKeystore(customPath, cleanSeed, secretPass);
    process.env.PTQVI_KEYSTORE_PASS = secretPass;
    setKeystorePassphrase(secretPass);
    const derived = deriveNanoAccount(cleanSeed, Number.isInteger(index) && index >= 0 ? index : accountIndex);
    return {
      address: derived.address,
      walletAddress: derived.address,
      hasNodeSeed: true
    };
  }

  return {
    events,
    keystorePath,
    initWallet,
    hasNodeSeed,
    isKeystoreUnlocked,
    setKeystorePassphrase,
    setRpcConfig,
    getRpcConfig,
    getActiveWalletAddress,
    generateBlockWork,
    callRpc,
    sendNano,
    executeOnChainBatch,
    verifyOnChainReceipt,
    pocketPendingBlock,
    sweepReceivableBlocks,
    startAutoPocket,
    stopAutoPocket
  };
}
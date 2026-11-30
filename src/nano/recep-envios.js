/* ========================================================================
   PTQVI NODE — PUENTE ON-CHAIN NANO (RPC + FIRMA ED25519 + AUTO-RECEIVE)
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
const HEX_64_REGEX = /^[0-9A-F]{64}$/;
const MAX_TRACKED_RECEIVES = 5000;
const LOGICAL_RPC_ERROR_REGEX =
  /account not found|bad account|invalid block|insufficient balance|unreceivable|old block|fork/i;

const PUBLIC_RPC_FALLBACKS = Object.freeze([
  "https://rainstorm.city/api",
  "https://nodes.nanolify.com/0",
  "https://nano.app/api/rpc",
  "https://rpc.nano.to"
]);

function isLocalEndpoint(url) {
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?/i.test(String(url || ""));
}

/**
 * Convierte un monto decimal XNO (string o number) a BigInt RAW exacto (1 XNO = 10^30 RAW).
 */
export function xnoToRawBigInt(montoXNO) {
  if (montoXNO === null || montoXNO === undefined) return 0n;
  let str = String(montoXNO).trim();
  if (!str) return 0n;

  if (/e/i.test(str)) {
    const num = Number(str);
    if (!Number.isFinite(num) || num <= 0) return 0n;
    str = num.toFixed(30);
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
  if (!passphrase || String(passphrase).length < 8) {
    throw new Error("La contraseña del keystore debe tener al menos 8 caracteres.");
  }

  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.pbkdf2Sync(String(passphrase), salt, 100000, 32, "sha256");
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

  fs.writeFileSync(tmpPath, serialized, { encoding: "utf-8", mode: 0o600 });
  fs.renameSync(tmpPath, keystorePath);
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
 */
export function createPtqviNanoBridge({ config = {}, dataDir = "./data" } = {}) {
  const events = new EventEmitter();
  const keystorePath = path.resolve(dataDir, "nano-keystore.json");
  const accountIndex = Number.isInteger(config?.nano?.accountIndex) ? config.nano.accountIndex : 0;

  const customFallbacks = Array.isArray(config?.nano?.fallbackRpcUrls)
    ? config.nano.fallbackRpcUrls
    : PUBLIC_RPC_FALLBACKS;

  const fallbackEndpoints = config?.nano?.disablePublicFallback ? [] : customFallbacks;

  const primaryRpc = String(config?.nano?.rpcUrl || "http://127.0.0.1:7076").trim();
  const rpcEndpoints = Array.from(
    new Set([primaryRpc, ...fallbackEndpoints].map((u) => String(u || "").trim()).filter(Boolean))
  );

  const apiKey = String(process.env.PTQVI_NANO_RPC_KEY || config?.nano?.apiKey || "").trim();
  const passphrase = String(process.env.PTQVI_KEYSTORE_PASS || config?.nano?.passphrase || "");
  const remoteTimeoutMs = Number(config?.nano?.rpcTimeoutMs) || 5000;
  const localTimeoutMs = Number(config?.nano?.localRpcTimeoutMs) || 2000;

  let txQueue = Promise.resolve();
  const processedReceiveHashes = new Set();
  let pocketPollTimer = null;

  function rememberReceiveHash(hash) {
    if (processedReceiveHashes.size >= MAX_TRACKED_RECEIVES) {
      const oldest = processedReceiveHashes.values().next().value;
      if (oldest) processedReceiveHashes.delete(oldest);
    }
    processedReceiveHashes.add(hash);
  }

  function getActiveWalletAddress() {
    const configured = normalizeNanoAddress(config?.nano?.nodeWalletAddress);
    const hasValidConfig = isStrictNanoAddress(configured);

    try {
      const seed = loadNodeSeed({ keystorePath, passphrase });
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

  /**
   * Ejecuta una llamada RPC con fallback automático entre nodo local y nodos públicos,
   * adjuntando API Key únicamente al endpoint compatible y registrando fallos/latencia.
   */
  async function callRpc(action, params = {}) {
    let lastError = null;

    for (const endpoint of rpcEndpoints) {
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
          throw new Error(`HTTP ${res.status} (${res.statusText || "error"})`);
        }

        const data = await res.json();
        if (data.error) {
          const rpcErr = new Error(data.error);
          if (LOGICAL_RPC_ERROR_REGEX.test(data.error)) {
            rpcErr.isLogicalRpcError = true;
          }
          throw rpcErr;
        }

        if (action === "block_info" || action === "process") {
          console.log(`[PTQVI NANO-RPC] ${action} OK en ${Date.now() - t0} ms via ${endpoint}`);
        }
        return data;
      } catch (err) {
        lastError = err;
        const elapsed = Date.now() - t0;
        if (!isLocal) {
          console.warn(
            `[PTQVI NANO-RPC] ${action} falló en ${endpoint} (${elapsed} ms): ${err.message}`
          );
        }
        if (err?.isLogicalRpcError) break;
      }
    }

    throw new Error(`Fallo en nodos RPC Nano (${action}): ${lastError?.message || "sin respuesta"}`);
  }

  /**
   * Firma y transmite un bloque 'send' individual de forma serializada (evita forks).
   */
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

      const seed = loadNodeSeed({ keystorePath, passphrase });
      const { secretKey, address: fromAddress } = deriveNanoAccount(seed, accountIndex);

      if (recipient === fromAddress) {
        throw new Error("No se permite auto-envío de XNO a la misma cuenta del nodo.");
      }

      const accountInfo = await callRpc("account_info", {
        account: fromAddress,
        representative: true
      });

      const currentBalanceRaw = BigInt(accountInfo.balance || "0");
      if (currentBalanceRaw < rawAmount) {
        throw new Error(
          `Saldo insuficiente en nodo PTQVI (${rawToXnoNumber(currentBalanceRaw, 10)} XNO < ${amountXno} XNO)`
        );
      }

      const newBalanceRaw = (currentBalanceRaw - rawAmount).toString();
      const workResp = await callRpc("work_generate", { hash: accountInfo.frontier });
      if (!workResp?.work) throw new Error("No se pudo generar PoW para bloque send.");

      const { hash, block } = nanocurrency.createBlock(secretKey, {
        balance: newBalanceRaw,
        link: recipient,
        previous: accountInfo.frontier,
        representative: accountInfo.representative || DEFAULT_REPRESENTATIVE,
        work: workResp.work
      });

      const processResp = await callRpc("process", {
        json_block: "true",
        subtype: "send",
        block
      });

      const txHash = processResp?.hash || hash;
      events.emit("tx:sent", { txHash, fromAddress, toAddress: recipient, amountXno });
      return { txHash, address: recipient, amountXno };
    };

    txQueue = txQueue.then(task, task);
    return txQueue;
  }

  /**
   * Ejecuta un lote de micropagos (Creador / Mingueros / Teatro) para wire-payment.js.
   */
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

  /**
   * Verifica on-chain mediante 'block_info' si un pago / recibo BEP-10 es auténtico.
   */
  async function verifyOnChainReceipt(txHash, expectedRecipient = "", { minAmountXno = 0 } = {}) {
    const cleanHash = String(txHash || "").trim().toUpperCase();
    if (!HEX_64_REGEX.test(cleanHash)) {
      return { verified: false, amountXno: 0, reason: "Formato txHash inválido (64 hex)." };
    }

    console.log(`[PTQVI NANO-RPC] Verificando recibo on-chain TX ${cleanHash.slice(0, 14)}...`);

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
      console.error(`[PTQVI NANO-RPC] ✖ Error verificando TX ${cleanHash.slice(0, 14)}...: ${err.message}`);
      return {
        verified: false,
        amountXno: 0,
        reason: err?.message || "Error consultando block_info en RPC."
      };
    }
  }

  /**
   * Embolsa (receive/open) un bloque pendiente específico de forma serializada.
   */
  function pocketPendingBlock(sendHash, amountRaw) {
    const cleanHash = String(sendHash || "").trim().toUpperCase();
    if (!HEX_64_REGEX.test(cleanHash) || processedReceiveHashes.has(cleanHash)) {
      return txQueue;
    }
    rememberReceiveHash(cleanHash);

    const task = async () => {
      try {
        const amountBig = BigInt(String(amountRaw || "0"));
        if (amountBig <= 0n) return null;

        const seed = loadNodeSeed({ keystorePath, passphrase });
        const { secretKey, publicKey, address } = deriveNanoAccount(seed, accountIndex);

        let accountInfo = null;
        let isOpenBlock = false;
        try {
          accountInfo = await callRpc("account_info", { account: address, representative: true });
        } catch (accErr) {
          if (/account not found/i.test(accErr?.message || "")) {
            isOpenBlock = true;
          } else {
            throw accErr;
          }
        }

        const previous = isOpenBlock ? ZERO_FRONTIER : accountInfo.frontier;
        const currentBalance = isOpenBlock ? 0n : BigInt(accountInfo.balance || "0");
        const newBalance = (currentBalance + amountBig).toString();
        const representative =
          !isOpenBlock && accountInfo.representative
            ? accountInfo.representative
            : DEFAULT_REPRESENTATIVE;

        const powTarget = isOpenBlock ? publicKey : previous;
        const workResp = await callRpc("work_generate", { hash: powTarget });
        if (!workResp?.work) throw new Error("No se pudo generar PoW para bloque receive.");

        const { hash, block } = nanocurrency.createBlock(secretKey, {
          balance: newBalance,
          link: cleanHash,
          previous,
          representative,
          work: workResp.work
        });

        const processResp = await callRpc("process", {
          json_block: "true",
          subtype: isOpenBlock ? "open" : "receive",
          block
        });

        const receiveHash = processResp?.hash || hash;
        const amountXno = rawToXnoNumber(amountBig, 10);
        events.emit("tx:received", { receiveHash, sendHash: cleanHash, address, amountXno });
        return receiveHash;
      } catch (err) {
        processedReceiveHashes.delete(cleanHash);
        events.emit("tx:error", { sendHash: cleanHash, error: err.message });
        return null;
      }
    };

    txQueue = txQueue.then(task, task);
    return txQueue;
  }

  /**
   * Consulta 'receivable' y embolsa todos los depósitos pendientes del nodo.
   */
  async function sweepReceivableBlocks() {
    const address = getActiveWalletAddress();
    if (!address) return 0;

    try {
      const resp = await callRpc("receivable", {
        account: address,
        count: "50",
        source: true
      });

      const blocks = resp?.blocks;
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

  return {
    events,
    keystorePath,
    getActiveWalletAddress,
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
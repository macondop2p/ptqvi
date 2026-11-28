/* ========================================================================
   PTQVI NODE — PUENTE ON-CHAIN NANO (RPC + FIRMA ED25519 + AUTO-RECEIVE)
   ubicacion: src/nano/recep-envios.js
   ======================================================================== */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import * as nanocurrency from "nanocurrency";

const ZERO_FRONTIER = "0000000000000000000000000000000000000000000000000000000000000000";
const DEFAULT_REPRESENTATIVE = "nano_1natrium1o3z5519ifou7xii8crpxpk8y65qmkih8e8bpsjri651oza8imdd";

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

export function rawToXnoNumber(rawStr, decimals = 6) {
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
 * Cifra y guarda una semilla Nano (64 hex) en disco usando AES-256-GCM + PBKDF2 (Node crypto).
 */
export function saveEncryptedKeystore(keystorePath, seedHex, passphrase) {
  const cleanSeed = String(seedHex || "").trim().toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(cleanSeed)) {
    throw new Error("La semilla Nano para el keystore del nodo debe tener 64 caracteres hexadecimales.");
  }
  if (!passphrase || passphrase.length < 8) {
    throw new Error("La contraseña del keystore debe tener al menos 8 caracteres.");
  }

  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.pbkdf2Sync(passphrase, salt, 100000, 32, "sha256");
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);

  const encrypted = Buffer.concat([cipher.update(cleanSeed, "utf-8"), cipher.final()]);
  const authTag = cipher.getAuthTag();

  fs.mkdirSync(path.dirname(keystorePath), { recursive: true });
  fs.writeFileSync(
    keystorePath,
    JSON.stringify(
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
    ),
    { mode: 0o600 }
  );
}

/**
 * Lee la semilla desde variable de entorno PTQVI_NANO_SEED o desde el keystore cifrado en disco.
 */
export function loadNodeSeed({ keystorePath, passphrase = "" } = {}) {
  const envSeed = String(process.env.PTQVI_NANO_SEED || "").trim().toUpperCase();
  if (/^[0-9A-F]{64}$/.test(envSeed)) {
    return envSeed;
  }

  if (!keystorePath || !fs.existsSync(keystorePath)) {
    throw new Error("No se encontró semilla Nano en PTQVI_NANO_SEED ni en el keystore del nodo.");
  }

  const payload = JSON.parse(fs.readFileSync(keystorePath, "utf-8"));
  const salt = Buffer.from(payload.salt, "hex");
  const iv = Buffer.from(payload.iv, "hex");
  const authTag = Buffer.from(payload.authTag, "hex");
  const ciphertext = Buffer.from(payload.ciphertext, "hex");

  const key = crypto.pbkdf2Sync(passphrase, salt, 100000, 32, "sha256");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf-8");
  if (!/^[0-9A-F]{64}$/.test(decrypted)) {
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

  const rpcEndpoints = [
    config?.nano?.rpcUrl || "http://127.0.0.1:7076",
    "https://rpc.nano.to",
    "https://mynano.ninja/api/node"
  ].filter(Boolean);

  const apiKey = process.env.PTQVI_NANO_RPC_KEY || config?.nano?.apiKey || "";
  const passphrase = process.env.PTQVI_KEYSTORE_PASS || config?.nano?.passphrase || "";

  let txQueue = Promise.resolve();
  const processedReceiveHashes = new Set();
  let pocketPollTimer = null;

  function deriveAccountFromSeed(seedHex, index = 0) {
    const secretKey = nanocurrency.deriveSecretKey(seedHex, index);
    const publicKey = nanocurrency.derivePublicKey(secretKey);
    const address = nanocurrency.deriveAddress(publicKey, { useNanoPrefix: true });
    return { secretKey, publicKey, address };
  }

  function getActiveWalletAddress() {
    if (config?.nano?.nodeWalletAddress && nanocurrency.checkAddress(config.nano.nodeWalletAddress)) {
      return config.nano.nodeWalletAddress;
    }
    try {
      const seed = loadNodeSeed({ keystorePath, passphrase });
      return deriveAccountFromSeed(seed, 0).address;
    } catch {
      return "";
    }
  }

  /**
   * Ejecuta una llamada RPC con fallback automático entre nodo local (7076) y nodos públicos.
   */
  async function callRpc(action, params = {}) {
    let lastError = null;

    for (const endpoint of rpcEndpoints) {
      try {
        const headers = { "Content-Type": "application/json" };
        if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;

        const res = await fetch(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify({
            action,
            ...(apiKey ? { key: apiKey } : {}),
            ...params
          }),
          signal: AbortSignal.timeout(10000)
        });

        if (!res.ok) throw new Error(`HTTP ${res.status} en ${endpoint}`);
        const data = await res.json();
        if (data.error) throw new Error(data.error);
        return data;
      } catch (err) {
        lastError = err;
      }
    }

    throw new Error(`Fallo en todos los nodos RPC Nano (${action}): ${lastError?.message}`);
  }

  /**
   * Firma y transmite un bloque 'send' individual de forma serializada (evita forks).
   */
  function sendNano(toAddress, amountXno) {
    const task = async () => {
      const recipient = String(toAddress || "").trim().toLowerCase();
      if (!nanocurrency.checkAddress(recipient)) {
        throw new Error(`Dirección Nano destino inválida: ${recipient}`);
      }

      const rawAmount = xnoToRawBigInt(amountXno);
      if (rawAmount <= 0n) {
        throw new Error("El monto a enviar debe ser mayor a 0 XNO.");
      }

      const seed = loadNodeSeed({ keystorePath, passphrase });
      const { secretKey, address: fromAddress } = deriveAccountFromSeed(seed, 0);

      const accountInfo = await callRpc("account_info", {
        account: fromAddress,
        representative: true
      });

      const currentBalanceRaw = BigInt(accountInfo.balance || "0");
      if (currentBalanceRaw < rawAmount) {
        throw new Error(
          `Saldo insuficiente en nodo PTQVI (${rawToXnoNumber(currentBalanceRaw)} XNO < ${amountXno} XNO)`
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
   * Verifica on-chain mediante 'block_info' si un recibo BEP-10 es auténtico.
   */
  async function verifyOnChainReceipt(txHash, expectedRecipient = "") {
    const cleanHash = String(txHash || "").trim().toUpperCase();
    if (!/^[0-9A-F]{64}$/.test(cleanHash)) {
      return { verified: false, amountXno: 0 };
    }

    try {
      const info = await callRpc("block_info", { json_block: "true", hash: cleanHash });
      if (!info || info.confirmed === "false") {
        return { verified: false, amountXno: 0 };
      }

      const subtype = info.subtype || info.contents?.subtype;
      const linkAccount = String(info.contents?.link_as_account || "").toLowerCase();

      if (subtype !== "send") {
        return { verified: false, amountXno: 0 };
      }
      if (expectedRecipient && linkAccount !== expectedRecipient.toLowerCase()) {
        return { verified: false, amountXno: 0 };
      }

      return {
        verified: true,
        amountXno: rawToXnoNumber(info.amount || "0", 6)
      };
    } catch {
      return { verified: false, amountXno: 0 };
    }
  }

  /**
   * Embolsa (receive) un bloque pendiente específico de forma serializada.
   */
  function pocketPendingBlock(sendHash, amountRaw) {
    const cleanHash = String(sendHash || "").trim().toUpperCase();
    if (!cleanHash || processedReceiveHashes.has(cleanHash)) return txQueue;
    processedReceiveHashes.add(cleanHash);

    const task = async () => {
      try {
        const seed = loadNodeSeed({ keystorePath, passphrase });
        const { secretKey, publicKey, address } = deriveAccountFromSeed(seed, 0);

        let accountInfo = null;
        let isOpenBlock = false;
        try {
          accountInfo = await callRpc("account_info", { account: address, representative: true });
        } catch {
          isOpenBlock = true;
        }

        const previous = isOpenBlock ? ZERO_FRONTIER : accountInfo.frontier;
        const currentBalance = isOpenBlock ? 0n : BigInt(accountInfo.balance || "0");
        const newBalance = (currentBalance + BigInt(amountRaw)).toString();
        const representative = (!isOpenBlock && accountInfo.representative)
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
        const amountXno = rawToXnoNumber(amountRaw, 6);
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
      for (const [sendHash, info] of entries) {
        const amountRaw = typeof info === "object" ? info.amount : info;
        await pocketPendingBlock(sendHash, amountRaw);
      }
      return entries.length;
    } catch {
      return 0;
    }
  }

  function startAutoPocket(intervalMs = 30000) {
    stopAutoPocket();
    sweepReceivableBlocks();
    pocketPollTimer = setInterval(sweepReceivableBlocks, intervalMs);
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
/* ========================================================================
   PTQVI NODE — GESTIÓN DE BILLETERA NANO (GENERACIÓN, VALIDACIÓN Y MAGNET)
   ubicacion: src/nano/wallet.js
   ======================================================================== */

import * as nanocurrency from "nanocurrency";
import {
  saveEncryptedKeystore,
  loadNodeSeed
} from "./recep-envios.js";

const STRICT_NANO_REGEX = /^nano_[13][13456789abcdefghijkmnopqrstuwxyz]{59}$/;
const HEX_64_REGEX = /^[0-9A-F]{64}$/;
const INFOHASH_40_REGEX = /^[0-9a-f]{40}$/;
const MAX_ACCOUNT_INDEX = 0xffffffff;

/**
 * Normaliza prefijo antiguo xrb_ a nano_ en minúsculas sin espacios.
 */
export function normalizeNanoAddress(address) {
  return String(address || "")
    .trim()
    .toLowerCase()
    .replace(/^xrb_/, "nano_");
}

/**
 * Validación estricta de dirección Nano:
 * 1. Rechaza mayúsculas (evita ataques de duplicación visual no canónica).
 * 2. Verifica estructura Base32 (65 caracteres).
 * 3. Verifica suma de comprobación criptográfica Blake2b.
 */
export function isStrictNanoAddress(address) {
  if (typeof address !== "string") return false;
  if (/[A-Z]/.test(address)) return false;
  if (!STRICT_NANO_REGEX.test(address)) return false;
  return Boolean(nanocurrency?.checkAddress?.(address));
}

/**
 * Deriva clave privada, pública y dirección nano_ a partir de una semilla de 64 hex.
 */
export function deriveNanoAccount(seedHex, index = 0) {
  const cleanSeed = String(seedHex || "").trim().toUpperCase();
  if (!HEX_64_REGEX.test(cleanSeed)) {
    throw new Error("La semilla Nano debe tener exactamente 64 caracteres hexadecimales.");
  }

  if (!Number.isInteger(index) || index < 0 || index > MAX_ACCOUNT_INDEX) {
    throw new Error(
      `Índice de derivación Nano inválido: ${index} (debe ser entero entre 0 y ${MAX_ACCOUNT_INDEX}).`
    );
  }

  const secretKey = nanocurrency.deriveSecretKey(cleanSeed, index);
  const publicKey = nanocurrency.derivePublicKey(secretKey);
  const address = normalizeNanoAddress(
    nanocurrency.deriveAddress(publicKey, { useNanoPrefix: true })
  );

  if (!isStrictNanoAddress(address)) {
    throw new Error("No se pudo derivar una dirección Nano canónica válida desde la semilla.");
  }

  return {
    index,
    seed: cleanSeed,
    secretKey,
    publicKey,
    address
  };
}

/**
 * Genera o importa una billetera Nano y la guarda cifrada (AES-256-GCM) en el keystore del nodo.
 */
export async function initNodeWallet({
  keystorePath,
  passphrase,
  existingSeedHex = null,
  accountIndex = 0,
  returnSeed = false
} = {}) {
  const generatedSeed = existingSeedHex
    ? String(existingSeedHex).trim().toUpperCase()
    : (await nanocurrency.generateSeed()).toUpperCase();

  const account = deriveNanoAccount(generatedSeed, accountIndex);

  if (keystorePath) {
    const cleanPass = String(passphrase || "");
    if (cleanPass.trim().length < 8) {
      throw new Error(
        "Se requiere una passphrase de al menos 8 caracteres visibles para cifrar el keystore Nano."
      );
    }
    saveEncryptedKeystore(keystorePath, account.seed, cleanPass);
  }

  return {
    address: account.address,
    publicKey: account.publicKey,
    ...(returnSeed || !keystorePath ? { seed: account.seed } : {})
  };
}

/**
 * Obtiene la dirección Nano activa del nodo desde keystore cifrado, variable de entorno
 * o configuración, alertando si existe discrepancia entre fuentes.
 */
export function resolveNodeWalletAddress({
  configWallet = "",
  keystorePath = "",
  passphrase = "",
  envSeedHex = "",
  accountIndex = 0
} = {}) {
  const configured = normalizeNanoAddress(configWallet);
  const hasValidConfig = isStrictNanoAddress(configured);

  let derivedActiveAddress = "";

  if (keystorePath && passphrase) {
    try {
      const seed = loadNodeSeed({ keystorePath, passphrase });
      derivedActiveAddress = deriveNanoAccount(seed, accountIndex).address;
    } catch {
      // Keystore aún no inicializado o passphrase pendiente
    }
  }

  if (!derivedActiveAddress && envSeedHex) {
    try {
      derivedActiveAddress = deriveNanoAccount(envSeedHex, accountIndex).address;
    } catch {
      // Semilla en variable de entorno inválida
    }
  }

  if (hasValidConfig && derivedActiveAddress && configured !== derivedActiveAddress) {
    console.warn(
      `[PTQVI WALLET] Discrepancia detectada: configWallet (${configured}) difiere de la semilla activa (${derivedActiveAddress}). Se prioriza la dirección derivada.`
    );
    return derivedActiveAddress;
  }

  return derivedActiveAddress || (hasValidConfig ? configured : "");
}

/**
 * Construye un enlace Magnet compatible con NanFlix y PTQVI anexando creator_wallet
 * y los trackers WebSocket deduplicados del nodo dedicado.
 */
export function buildNanflixMagnetURI({
  infoHash,
  name = "Rollo_PTQVI",
  creatorWallet = "",
  trackers = []
} = {}) {
  const cleanHash = String(infoHash || "").trim().toLowerCase();
  if (!INFOHASH_40_REGEX.test(cleanHash)) {
    throw new Error("InfoHash inválido: debe tener 40 caracteres hexadecimales.");
  }

  const cleanName =
    String(name || "Rollo_PTQVI").replace(/[\r\n]+/g, " ").trim() || "Rollo_PTQVI";
  const parts = [
    `xt=urn:btih:${cleanHash}`,
    `dn=${encodeURIComponent(cleanName)}`
  ];

  const normalizedWallet = normalizeNanoAddress(creatorWallet);
  if (normalizedWallet) {
    if (!isStrictNanoAddress(normalizedWallet)) {
      throw new Error(`La wallet del creador no es una dirección Nano válida: ${creatorWallet}`);
    }
    parts.push(`creator_wallet=${encodeURIComponent(normalizedWallet)}`);
  }

  const uniqueTrackers = Array.from(
    new Set(
      (Array.isArray(trackers) ? trackers : [])
        .map((tr) => String(tr || "").trim())
        .filter(Boolean)
    )
  );

  for (const tr of uniqueTrackers) {
    parts.push(`tr=${encodeURIComponent(tr)}`);
  }

  return `magnet:?${parts.join("&")}`;
}
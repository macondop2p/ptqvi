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
  return nanocurrency.checkAddress(address);
}

/**
 * Deriva clave privada, pública y dirección nano_ a partir de una semilla de 64 hex.
 */
export function deriveNanoAccount(seedHex, index = 0) {
  const cleanSeed = String(seedHex || "").trim().toUpperCase();
  if (!HEX_64_REGEX.test(cleanSeed)) {
    throw new Error("La semilla Nano debe tener exactamente 64 caracteres hexadecimales.");
  }

  const secretKey = nanocurrency.deriveSecretKey(cleanSeed, index);
  const publicKey = nanocurrency.derivePublicKey(secretKey);
  const address = nanocurrency.deriveAddress(publicKey, { useNanoPrefix: true });

  return {
    seed: cleanSeed,
    secretKey,
    publicKey,
    address
  };
}

/**
 * Genera una nueva billetera Nano y la guarda cifrada en el keystore del nodo PTQVI.
 */
export async function initNodeWallet({ keystorePath, passphrase, existingSeedHex = null } = {}) {
  const seed = existingSeedHex
    ? String(existingSeedHex).trim().toUpperCase()
    : (await nanocurrency.generateSeed()).toUpperCase();

  const account = deriveNanoAccount(seed, 0);

  if (keystorePath && passphrase) {
    saveEncryptedKeystore(keystorePath, account.seed, passphrase);
  }

  return {
    address: account.address,
    publicKey: account.publicKey,
    seed: account.seed
  };
}

/**
 * Obtiene la dirección Nano activa del nodo desde config, entorno o keystore cifrado.
 */
export function resolveNodeWalletAddress({ configWallet = "", keystorePath = "", passphrase = "" } = {}) {
  const candidate = String(configWallet || "").trim().toLowerCase().replace(/^xrb_/, "nano_");
  if (isStrictNanoAddress(candidate)) {
    return candidate;
  }

  try {
    const seed = loadNodeSeed({ keystorePath, passphrase });
    return deriveNanoAccount(seed, 0).address;
  } catch {
    return "";
  }
}

/**
 * Construye un enlace Magnet compatible con NanFlix y PTQVI anexando creator_wallet
 * y los trackers WebSocket del nodo dedicado.
 */
export function buildNanflixMagnetURI({
  infoHash,
  name = "Rollo_PTQVI",
  creatorWallet = "",
  trackers = []
} = {}) {
  const cleanHash = String(infoHash || "").trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(cleanHash)) {
    throw new Error("InfoHash inválido: debe tener 40 caracteres hexadecimales.");
  }

  const params = new URLSearchParams();
  params.set("dn", name);

  const normalizedWallet = String(creatorWallet || "").trim().toLowerCase().replace(/^xrb_/, "nano_");
  if (normalizedWallet) {
    if (!isStrictNanoAddress(normalizedWallet)) {
      throw new Error(`La wallet del creador no es una dirección Nano válida: ${creatorWallet}`);
    }
    params.set("creator_wallet", normalizedWallet);
  }

  let uri = `magnet:?xt=urn:btih:${cleanHash}&${params.toString()}`;
  for (const tr of trackers) {
    if (tr) {
      uri += `&tr=${encodeURIComponent(tr)}`;
    }
  }

  return uri;
}
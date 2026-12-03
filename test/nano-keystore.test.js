/* ========================================================================
   PTQVI NODE — TEST DE CUSTODIA Y CIFRADO DE CLAVE PRIVADA / SEMILLA NANO
   ubicacion: test/nano-keystore.test.js
   ejecucion: node --test test/nano-keystore.test.js
   ======================================================================== */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import * as nanocurrency from "nanocurrency";

import {
  saveEncryptedKeystore,
  loadNodeSeed,
  createPtqviNanoBridge
} from "../src/nano/recep-envios.js";
import { deriveNanoAccount, isStrictNanoAddress } from "../src/nano/wallet.js";
import { createGovernanceRoutesHandler } from "../src/api/routes-governance.js";

/**
 * Helper para simular peticiones HTTP (req/res) contra routes-governance.js sin abrir puertos.
 */
function createMockHttpPair({ method = "GET", url = "/api/status", body = null } = {}) {
  const payloadStr = body !== null ? JSON.stringify(body) : "";
  const req = Readable.from(payloadStr ? [Buffer.from(payloadStr, "utf-8")] : []);
  req.method = method;
  req.url = url;
  req.headers = {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(payloadStr))
  };

  let statusCode = 200;
  let rawResponse = "";
  const headers = {};

  const res = {
    writeHead(code, hdrs = {}) {
      statusCode = code;
      Object.assign(headers, hdrs);
    },
    setHeader(k, v) {
      headers[k.toLowerCase()] = v;
    },
    end(chunk = "") {
      rawResponse += Buffer.isBuffer(chunk) ? chunk.toString("utf-8") : String(chunk);
    }
  };

  return {
    req,
    res,
    getResult() {
      return {
        statusCode,
        headers,
        json: rawResponse ? JSON.parse(rawResponse) : null
      };
    }
  };
}

describe("Custodia Cifrada de Semilla / Clave Privada Nano (PTQVI)", () => {
  let tempDir = "";
  let keystorePath = "";
  let testSeedHex = "";
  let expectedAddress = "";
  let prevEnvSeed;
  let prevEnvPass;

  beforeEach(async () => {
    prevEnvSeed = process.env.PTQVI_NANO_SEED;
    prevEnvPass = process.env.PTQVI_KEYSTORE_PASS;
    delete process.env.PTQVI_NANO_SEED;
    delete process.env.PTQVI_KEYSTORE_PASS;

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ptqvi-keystore-test-"));
    keystorePath = path.join(tempDir, "nano-keystore.json");

    // Generar una semilla criptográfica real de 64 caracteres hexadecimales para la prueba
    testSeedHex = (await nanocurrency.generateSeed()).toUpperCase();
    expectedAddress = deriveNanoAccount(testSeedHex, 0).address;
  });

  afterEach(() => {
    if (prevEnvSeed === undefined) delete process.env.PTQVI_NANO_SEED;
    else process.env.PTQVI_NANO_SEED = prevEnvSeed;

    if (prevEnvPass === undefined) delete process.env.PTQVI_KEYSTORE_PASS;
    else process.env.PTQVI_KEYSTORE_PASS = prevEnvPass;

    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("1. Cifra en disco con AES-256-GCM sin exponer la semilla en texto plano y la descifra con la passphrase correcta", () => {
    const passphrase = "CabinaMacondo2026!Secure";

    saveEncryptedKeystore(keystorePath, testSeedHex, passphrase);

    assert.equal(fs.existsSync(keystorePath), true, "Debe existir nano-keystore.json en disco");

    const diskContent = fs.readFileSync(keystorePath, "utf-8");
    const parsed = JSON.parse(diskContent);

    assert.equal(parsed.version, 1);
    assert.equal(parsed.cipher, "aes-256-gcm");
    assert.equal(
      diskContent.includes(testSeedHex),
      false,
      "CRÍTICO: La semilla privada nunca debe aparecer en texto plano dentro del archivo JSON"
    );

    const recoveredSeed = loadNodeSeed({ keystorePath, passphrase });
    assert.equal(recoveredSeed, testSeedHex);

    const derived = deriveNanoAccount(recoveredSeed, 0);
    assert.equal(derived.address, expectedAddress);
    assert.equal(isStrictNanoAddress(derived.address), true);
  });

  it("2. Rechaza contraseñas incorrectas, contraseñas cortas (<8 chars) y semillas malformadas", () => {
    const validPass = "ClaveValida123";
    saveEncryptedKeystore(keystorePath, testSeedHex, validPass);

    // Contraseña errónea al descifrar
    assert.throws(
      () => loadNodeSeed({ keystorePath, passphrase: "ClaveEquivocada999" }),
      /Unsupported state|unable to authenticate|passphrase incorrecta/i
    );

    // Contraseña menor a 8 caracteres
    assert.throws(
      () => saveEncryptedKeystore(keystorePath, testSeedHex, "1234567"),
      /al menos 8 caracteres/i
    );

    // Semilla inválida (longitud distinta de 64 hex)
    assert.throws(
      () => saveEncryptedKeystore(keystorePath, "ABCDEF1234", validPass),
      /64 caracteres hexadecimales/i
    );
  });

  it("3. Flujo REST POST /api/nano/wallet/init activa el modo firmante y actualiza GET /api/status", async () => {
    const nanoBridge = createPtqviNanoBridge({
      config: {
        nano: {
          disablePublicFallback: true,
          rpcUrl: "http://127.0.0.1:59999" // Puerto cerrado para no hacer tráfico real en el test
        }
      },
      dataDir: tempDir
    });

    const govRoutes = createGovernanceRoutesHandler({
      config: {
        nodeName: "PTQVI-TEST-NODE",
        storage: { dataDir: tempDir }
      },
      nanoBridge
    });

    // Paso A: Estado inicial sin keystore -> Watch-Only
    assert.equal(nanoBridge.hasNodeSeed(), false);

    // Paso B: Enviar POST /api/nano/wallet/init como lo hace modals-container.js
    const initCall = createMockHttpPair({
      method: "POST",
      url: "/api/nano/wallet/init",
      body: {
        seed: testSeedHex,
        passphrase: "PasswordSuperSegura2026"
      }
    });

    const handledInit = await govRoutes.handleAdminGovernanceRoutes(
      initCall.req,
      initCall.res,
      "/api/nano/wallet/init"
    );
    assert.equal(handledInit, true);

    const initResp = initCall.getResult();
    assert.equal(initResp.statusCode, 200);
    assert.equal(initResp.json.ok, true);
    assert.equal(initResp.json.hasNodeSeed, true);
    assert.equal(initResp.json.address, expectedAddress);

    // Paso C: Verificar que nanoBridge ahora firma y deriva la dirección activa
    assert.equal(nanoBridge.hasNodeSeed(), true);
    assert.equal(nanoBridge.getActiveWalletAddress(), expectedAddress);

    // Paso D: Consultar GET /api/status y verificar telemetría actualizada
    const statusCall = createMockHttpPair({ method: "GET", url: "/api/status" });
    await govRoutes.handlePublicGovernanceRoutes(statusCall.req, statusCall.res, "/api/status");

    const statusResp = statusCall.getResult();
    assert.equal(statusResp.statusCode, 200);
    assert.equal(statusResp.json.nano.walletAddress, expectedAddress);
    assert.equal(statusResp.json.nano.hasNodeSeed, true);
    assert.equal(statusResp.json.tulpa.hasNodeSeed, true);
  });
});
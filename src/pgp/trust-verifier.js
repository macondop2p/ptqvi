/* ========================================================================
   PTQVI NODE — VERIFICADOR PGP, AVALES MINGUEROS Y REDENCIÓN LA MITA
   ubicacion: src/pgp/trust-verifier.js
   ======================================================================== */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import * as openpgp from "openpgp";
import {
  TRUST_STATES,
  WIRE_CHUNK_BYTES,
  normalizePgpFingerprint
} from "../p2p/wire-handshake.js";

const DEFAULT_ADMIN_FINGERPRINT = "43EDF890EE3FA07AA14A42033B17E4464CABCFB8";
const DEFAULT_ADMIN_PUBLIC_KEY_ARMORED = `-----BEGIN PGP PUBLIC KEY BLOCK-----
Comment: ID de usuario:\tmacondo-claves
Comment: Huella digital:\t43EDF890EE3FA07AA14A42033B17E4464CABCFB8

mDMEauZtwBYJKwYBBAHaRw8BAQdAnsMHJ0hTzrUMtPutCD35Ot6lUDKasDBdWrdT
aA3aWoS0Dm1hY29uZG8tY2xhdmVziJkEExYKAEEWIQRD7fiQ7j+geqFKQgM7F+RG
TKvPuAUCauZtwAIbAwUJBaSc0AULCQgHAgIiAgYVCgkICwIEFgIDAQIeBwIXgAAK
CRA7F+RGTKvPuJJ7AQCqntCY1xTy+wCGm2SxOgUTVPnLzhersQn0wb0Hy55ErQEA
3LDe8eiP5hn9wtjQzM8hlDw4ss8gQSrOuROyq7SlfgC4OARq5m3AEgorBgEEAZdV
AQUBAQdA9nQahzsohSltAyEvXOvLY9pJmXufuRMujBV/hdNk6HkDAQgHiH4EGBYK
ACYWIQRD7fiQ7j+geqFKQgM7F+RGTKvPuAUCauZtwAIbDAUJBaSc0AAKCRA7F+RG
TKvPuGnMAQDvyqNkcOcrwtVitprBYO/Vtwr8FHfD8pP3bemqSuVnnQEA16DTsVPV
4SHkXd+CgXbd5OlfKPuBrGk7CMhHnmbXTAo=
=C/yR
-----END PGP PUBLIC KEY BLOCK-----`;

const CHUNKS_PER_GB = (1024 * 1024 * 1024) / WIRE_CHUNK_BYTES; // 65,536 bloques de 16 KB = 1 GB
const MAX_COMPLETED_MITA_HISTORY = 1000;
const INFOHASH_40_REGEX = /^[a-f0-9]{40}$/i;

function normalizeHashesList(list) {
  if (!Array.isArray(list)) return [];
  return Array.from(
    new Set(
      list
        .map((h) => String(h || "").trim().toLowerCase())
        .filter((h) => INFOHASH_40_REGEX.test(h))
    )
  );
}

/**
 * Crea el motor de confianza PGP (Web of Trust + Mingueros + La Mita) para PTQVI.
 */
export function createPtqviTrustVerifier({
  dataDir = "./data",
  adminFingerprint = DEFAULT_ADMIN_FINGERPRINT,
  adminPublicKeyArmored = DEFAULT_ADMIN_PUBLIC_KEY_ARMORED,
  mingueroQuorum = 2
} = {}) {
  const events = new EventEmitter();
  const trustDbPath = path.resolve(dataDir, "pgp-trust.json");
  const pinnedAdminFp = normalizePgpFingerprint(adminFingerprint) || DEFAULT_ADMIN_FINGERPRINT;
  const quorumRequired = Math.max(1, Number(mingueroQuorum) || 2);

  let dirty = false;
  let store = {
    updatedAt: new Date().toISOString(),
    adminFingerprint: pinnedAdminFp,
    identities: {},
    guilds: {},
    completedMitas: []
  };

  function loadStore() {
    try {
      if (fs.existsSync(trustDbPath)) {
        const rawText = fs.readFileSync(trustDbPath, "utf-8").replace(/^\uFEFF/, "");
        const raw = JSON.parse(rawText);
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          store = {
            ...store,
            ...raw,
            adminFingerprint: pinnedAdminFp,
            identities:
              raw.identities && typeof raw.identities === "object" && !Array.isArray(raw.identities)
                ? raw.identities
                : {},
            guilds:
              raw.guilds && typeof raw.guilds === "object" && !Array.isArray(raw.guilds)
                ? raw.guilds
                : {},
            completedMitas: Array.isArray(raw.completedMitas) ? raw.completedMitas : []
          };
        }
      }
    } catch (err) {
      console.warn(
        `[PTQVI PGP] No se pudo leer ${trustDbPath}, iniciando registro limpio:`,
        err.message
      );
      try {
        fs.copyFileSync(trustDbPath, `${trustDbPath}.corrupt.${Date.now()}`);
      } catch {}
    }
  }

  function saveStore() {
    store.updatedAt = new Date().toISOString();
    fs.mkdirSync(path.dirname(trustDbPath), { recursive: true });
    const tmpPath = `${trustDbPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    const serialized = JSON.stringify(store, null, 2);

    try {
      fs.writeFileSync(tmpPath, serialized, "utf-8");
      try {
        fs.renameSync(tmpPath, trustDbPath);
      } catch (renameErr) {
        if (process.platform === "win32" && (renameErr.code === "EPERM" || renameErr.code === "EBUSY")) {
          fs.copyFileSync(tmpPath, trustDbPath);
        } else {
          throw renameErr;
        }
      }
      dirty = false;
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

  loadStore();

  /* ----------------------------------------------------------------------
     1. GESTIÓN DE LLAVES PÚBLICAS, REVOCACIÓN Y CONSULTA DE ESTADO
     ---------------------------------------------------------------------- */

  async function registerPublicKey(armoredKey, { alias = "" } = {}) {
    const cleanArmored = String(armoredKey || "").trim();
    if (!cleanArmored.includes("BEGIN PGP PUBLIC KEY BLOCK")) {
      throw new Error("El bloque proporcionado no es una clave pública PGP válida (ASCII Armor).");
    }

    const parsedKey = await openpgp.readKey({ armoredKey: cleanArmored });
    const fp = normalizePgpFingerprint(parsedKey.getFingerprint());
    if (!fp || fp.length !== 40) {
      throw new Error("No se pudo extraer una huella PGP válida (40 hex) de la clave proporcionada.");
    }

    // Verificar que la llave no esté expirada ni revocada en su propia estructura OpenPGP
    await parsedKey.verifyPrimaryKey();

    const userIds = parsedKey.getUserIDs();
    const resolvedAlias = String(alias || userIds[0] || `PGP_${fp.slice(-8)}`).trim();

    const existing = store.identities[fp];
    const resolvedTrust =
      fp === pinnedAdminFp
        ? TRUST_STATES.MINGUERO
        : existing?.trustState || TRUST_STATES.ALLY;

    store.identities[fp] = {
      fingerprint: fp,
      keyId: fp.slice(-16),
      alias: resolvedAlias,
      publicKeyArmored: cleanArmored,
      trustState: resolvedTrust,
      endorsements: Array.isArray(existing?.endorsements) ? existing.endorsements : [],
      guildId: existing?.guildId || null,
      mita: existing?.mita || null,
      banned: fp === pinnedAdminFp ? false : Boolean(existing?.banned),
      ...(existing?.banReason ? { banReason: existing.banReason } : {}),
      ...(existing?.bannedBy ? { bannedBy: existing.bannedBy } : {}),
      ...(existing?.bannedAt ? { bannedAt: existing.bannedAt } : {}),
      registeredAt: existing?.registeredAt || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    saveStore();
    return { ...store.identities[fp] };
  }

  function revokeFingerprint(
    rawFingerprint,
    { reason = "REVOKED_BY_ADMIN", issuedBy = pinnedAdminFp } = {}
  ) {
    const fp = normalizePgpFingerprint(rawFingerprint);
    if (!fp || fp.length !== 40) {
      throw new Error("Huella PGP inválida para revocar (se requieren 40 hex).");
    }
    if (fp === pinnedAdminFp) {
      throw new Error("No se puede revocar la huella maestra del administrador.");
    }

    const existing = store.identities[fp] || {
      fingerprint: fp,
      keyId: fp.slice(-16),
      alias: `REVOCADO_${fp.slice(-6)}`,
      publicKeyArmored: "",
      trustState: TRUST_STATES.ALLY,
      endorsements: [],
      guildId: null,
      mita: null,
      registeredAt: new Date().toISOString()
    };

    existing.banned = true;
    existing.banReason = String(reason || "REVOKED_BY_ADMIN").trim();
    existing.bannedBy = normalizePgpFingerprint(issuedBy) || pinnedAdminFp;
    existing.bannedAt = new Date().toISOString();
    existing.updatedAt = new Date().toISOString();

    store.identities[fp] = existing;
    saveStore();

    events.emit("identity:revoked", {
      fingerprint: fp,
      reason: existing.banReason,
      bannedBy: existing.bannedBy
    });
    return { ...existing };
  }

  function isFingerprintBanned(rawFingerprint) {
    const fp = normalizePgpFingerprint(rawFingerprint);
    if (!fp || fp === pinnedAdminFp) return false;
    return Boolean(store.identities[fp]?.banned);
  }

  /**
   * Consulta el estado de confianza de una huella PGP.
   * Compatible directamente con `resolvePeerTrust` de wire-handshake.js.
   */
  function resolvePeerTrust(rawFingerprint) {
    const fp = normalizePgpFingerprint(rawFingerprint);
    if (!fp) return null;

    if (fp === pinnedAdminFp) {
      return {
        fingerprint: fp,
        alias: store.identities[fp]?.alias || "macondo-claves",
        trustState: TRUST_STATES.MINGUERO,
        isAdmin: true,
        banned: false,
        mitaRemainingChunks: 0,
        mitaRequiredChunks: 0,
        mitaCompletedChunks: 0
      };
    }

    const record = store.identities[fp];
    if (!record) {
      return {
        fingerprint: fp,
        trustState: TRUST_STATES.ALLY,
        isAdmin: false,
        banned: false,
        mitaRemainingChunks: 0,
        mitaRequiredChunks: 0,
        mitaCompletedChunks: 0
      };
    }

    const isMita = record.trustState === TRUST_STATES.MITA && record.mita;
    const required = isMita ? Number(record.mita.requiredChunks16KB) || 0 : 0;
    const completed = isMita ? Number(record.mita.completedChunks16KB) || 0 : 0;
    const remaining = isMita ? Math.max(0, required - completed) : 0;

    return {
      fingerprint: fp,
      alias: record.alias,
      trustState: record.trustState,
      guildId: record.guildId,
      isAdmin: false,
      banned: Boolean(record.banned),
      banReason: record.banReason || null,
      mitaRemainingChunks: remaining,
      mitaRequiredChunks: required,
      mitaCompletedChunks: completed
    };
  }

  /* ----------------------------------------------------------------------
     2. VERIFICACIÓN CRIPTOGRÁFICA DE FIRMAS CLEARTEXT (CATÁLOGOS / VOTOS)
     ---------------------------------------------------------------------- */

  async function verifyCleartextSignature(armoredSignedText, allowedSignerFingerprints = null) {
    const signedMessage = await openpgp.readCleartextMessage({
      cleartextMessage: String(armoredSignedText || "")
    });

    const signingKeyIDs = signedMessage.getSigningKeyIDs();
    if (!signingKeyIDs || signingKeyIDs.length === 0) {
      throw new Error("El mensaje PGP no contiene firmas adjuntas.");
    }

    const candidateKeys = [];
    const seenKeyFps = new Set();

    const addCandidateKey = async (armored) => {
      if (!armored) return;
      try {
        const keyObj = await openpgp.readKey({ armoredKey: armored });
        const keyFp = normalizePgpFingerprint(keyObj.getFingerprint());
        if (keyFp && !seenKeyFps.has(keyFp)) {
          seenKeyFps.add(keyFp);
          candidateKeys.push(keyObj);
        }
      } catch {
        // Ignorar llave malformada
      }
    };

    await addCandidateKey(adminPublicKeyArmored);
    if (!seenKeyFps.has(pinnedAdminFp)) {
      await addCandidateKey(DEFAULT_ADMIN_PUBLIC_KEY_ARMORED);
    }

    for (const idRecord of Object.values(store.identities)) {
      await addCandidateKey(idRecord.publicKeyArmored);
    }

    if (candidateKeys.length === 0) {
      throw new Error("No hay llaves públicas registradas en el nodo PTQVI para verificar la firma.");
    }

    const verification = await openpgp.verify({
      message: signedMessage,
      verificationKeys: candidateKeys,
      date: new Date()
    });

    let verifiedSig = null;
    for (const sig of verification.signatures || []) {
      try {
        await sig.verified;
        verifiedSig = sig;
        break;
      } catch {
        // Probar siguiente firma si hay múltiples
      }
    }

    if (!verifiedSig) {
      throw new Error("Ninguna firma del mensaje PGP pudo verificarse criptográficamente.");
    }

    const matchedKey = candidateKeys.find((k) =>
      k.getKeys().some((sub) => sub.getKeyID().equals(verifiedSig.keyID))
    );
    const signerFp = matchedKey ? normalizePgpFingerprint(matchedKey.getFingerprint()) : "";

    if (!signerFp) {
      throw new Error("No se pudo resolver la huella digital de la clave firmante.");
    }

    if (isFingerprintBanned(signerFp)) {
      throw new Error(`La clave firmante (${signerFp}) se encuentra revocada en este nodo.`);
    }

    if (Array.isArray(allowedSignerFingerprints) && allowedSignerFingerprints.length > 0) {
      const normalizedAllowed = allowedSignerFingerprints
        .map(normalizePgpFingerprint)
        .filter(Boolean);
      if (!normalizedAllowed.includes(signerFp)) {
        throw new Error(`El firmante (${signerFp}) no está autorizado para esta operación.`);
      }
    }

    return {
      valid: true,
      signerFingerprint: signerFp,
      signerTrust: resolvePeerTrust(signerFp),
      text: signedMessage.getText()
    };
  }

  /**
   * Verifica específicamente un manifiesto catalog.json.pgp firmado por el administrador.
   */
  async function verifyAdminCatalogManifest(armoredCatalogPgp) {
    const result = await verifyCleartextSignature(armoredCatalogPgp, [pinnedAdminFp]);
    const parsed = JSON.parse(result.text);

    if (Array.isArray(parsed.revokedFingerprints)) {
      for (const entry of parsed.revokedFingerprints) {
        const fp = typeof entry === "string" ? entry : entry?.pgpFingerprint;
        if (fp) {
          revokeFingerprint(fp, {
            reason: entry?.reason || "CATALOG_REVOCATION",
            issuedBy: pinnedAdminFp
          });
        }
      }
    }

    if (Array.isArray(parsed.mitaSentences)) {
      for (const sentence of parsed.mitaSentences) {
        if (sentence.pgpFingerprint && Number(sentence.requiredChunks16KB) > 0) {
          assignMitaSentence(sentence.pgpFingerprint, {
            reason: sentence.reason || "CATALOG_GOVERNANCE_SANCTION",
            requiredChunks16KB: sentence.requiredChunks16KB,
            targetInfoHashes: sentence.targetInfoHashes || [],
            issuedBy: pinnedAdminFp
          });
        }
      }
    }

    return {
      ...result,
      manifest: parsed
    };
  }

  /* ----------------------------------------------------------------------
     3. LOS MINGUEROS: COLECTIVOS DE SIEMBRA Y AVAL PGP M-DE-N
     ---------------------------------------------------------------------- */

  function registerMingaGuild({ guildId, name, targetInfoHashes = [], founderFingerprints = [] }) {
    const cleanId = String(guildId || "").trim().toLowerCase();
    if (!cleanId) throw new Error("El identificador del gremio Minguero es obligatorio.");

    const normalizedFounders = Array.from(
      new Set(founderFingerprints.map(normalizePgpFingerprint).filter(Boolean))
    );

    store.guilds[cleanId] = {
      guildId: cleanId,
      name: String(name || cleanId.toUpperCase()).trim(),
      targetInfoHashes: normalizeHashesList(targetInfoHashes),
      members: normalizedFounders,
      createdAt: store.guilds[cleanId]?.createdAt || new Date().toISOString()
    };

    for (const fp of normalizedFounders) {
      if (isFingerprintBanned(fp)) continue;

      if (!store.identities[fp]) {
        store.identities[fp] = {
          fingerprint: fp,
          keyId: fp.slice(-16),
          alias: `MINGUERO_${fp.slice(-6)}`,
          publicKeyArmored: "",
          trustState: TRUST_STATES.MINGUERO,
          endorsements: [pinnedAdminFp],
          guildId: cleanId,
          mita: null,
          banned: false,
          registeredAt: new Date().toISOString()
        };
      } else if (store.identities[fp].trustState !== TRUST_STATES.MITA) {
        store.identities[fp].trustState = TRUST_STATES.MINGUERO;
        store.identities[fp].guildId = cleanId;
      }
    }

    saveStore();
    return { ...store.guilds[cleanId] };
  }

  /**
   * Registra un aval criptográfico firmado por un Minguero (o el Admin) hacia un candidato.
   * Al alcanzar el quórum (`mingueroQuorum`), el candidato asciende a `TRUST_MINGUERO`.
   */
  async function submitMingueroEndorsement({
    candidateFingerprint,
    endorserFingerprint,
    guildId,
    signedEndorsementPgp = "",
    requireSignature = true
  }) {
    const candidateFp = normalizePgpFingerprint(candidateFingerprint);
    const endorserFp = normalizePgpFingerprint(endorserFingerprint);

    if (!candidateFp || candidateFp.length !== 40 || !endorserFp || endorserFp.length !== 40) {
      throw new Error("Huellas PGP de candidato y avalador inválidas (se requieren 40 hex).");
    }
    if (candidateFp === endorserFp) {
      throw new Error("Un nodo no puede auto-avalarse como Minguero.");
    }
    if (isFingerprintBanned(candidateFp)) {
      throw new Error("La huella del candidato se encuentra revocada y no puede ser avalada.");
    }

    const endorserTrust = resolvePeerTrust(endorserFp);
    if (endorserTrust?.banned) {
      throw new Error(`El avalador (${endorserFp}) tiene su clave revocada.`);
    }
    if (!endorserTrust?.isAdmin && endorserTrust?.trustState !== TRUST_STATES.MINGUERO) {
      throw new Error(`El avalador (${endorserFp}) no tiene rango TRUST_MINGUERO.`);
    }

    if (requireSignature && !String(signedEndorsementPgp || "").trim()) {
      throw new Error("Se requiere firma PGP cleartext ('signedEndorsementPgp') del avalador.");
    }

    if (signedEndorsementPgp) {
      const verified = await verifyCleartextSignature(signedEndorsementPgp, [endorserFp]);
      const signedBodyNorm = String(verified.text || "").replace(/\s+/g, "").toUpperCase();
      if (!signedBodyNorm.includes(candidateFp)) {
        throw new Error("La firma PGP del aval no incluye la huella digital del candidato.");
      }
    }

    if (!store.identities[candidateFp]) {
      store.identities[candidateFp] = {
        fingerprint: candidateFp,
        keyId: candidateFp.slice(-16),
        alias: `ALIADO_${candidateFp.slice(-6)}`,
        publicKeyArmored: "",
        trustState: TRUST_STATES.ALLY,
        endorsements: [],
        guildId: null,
        mita: null,
        banned: false,
        registeredAt: new Date().toISOString()
      };
    }

    const candidate = store.identities[candidateFp];
    if (candidate.trustState === TRUST_STATES.MITA) {
      throw new Error(
        "El candidato tiene una condena de La Mita activa; debe completarla antes de ser Minguero."
      );
    }

    if (!candidate.endorsements.includes(endorserFp)) {
      candidate.endorsements.push(endorserFp);
    }

    const promoted = endorserTrust.isAdmin || candidate.endorsements.length >= quorumRequired;
    if (promoted) {
      candidate.trustState = TRUST_STATES.MINGUERO;
      if (guildId) {
        candidate.guildId = String(guildId).trim().toLowerCase();
        const guild = store.guilds[candidate.guildId];
        if (guild && !guild.members.includes(candidateFp)) {
          guild.members.push(candidateFp);
        }
      }
      events.emit("minguero:promoted", {
        fingerprint: candidateFp,
        guildId: candidate.guildId,
        endorsements: candidate.endorsements.length
      });
    }

    candidate.updatedAt = new Date().toISOString();
    saveStore();
    return { promoted, candidate: { ...candidate } };
  }

  /* ----------------------------------------------------------------------
     4. LA MITA: CONDENA Y REDENCIÓN POR TRABAJO VERIFICABLE (16 KB)
     ---------------------------------------------------------------------- */

  function assignMitaSentence(
    rawFingerprint,
    {
      reason = "PROTOCOL_FRAUD",
      requiredChunks16KB = CHUNKS_PER_GB,
      targetInfoHashes = [],
      issuedBy = pinnedAdminFp
    } = {}
  ) {
    const fp = normalizePgpFingerprint(rawFingerprint);
    const issuerFp = normalizePgpFingerprint(issuedBy) || pinnedAdminFp;
    if (!fp || fp.length !== 40) throw new Error("Huella PGP inválida para asignar La Mita.");
    if (fp === pinnedAdminFp) {
      throw new Error("No se puede sancionar la huella maestra del administrador.");
    }

    const issuerTrust = resolvePeerTrust(issuerFp);
    if (issuerTrust?.banned) {
      throw new Error("Una identidad revocada no puede emitir sentencias de La Mita.");
    }
    if (!issuerTrust?.isAdmin && issuerTrust?.trustState !== TRUST_STATES.MINGUERO) {
      throw new Error(
        "Solo el Administrador o un nodo TRUST_MINGUERO puede emitir una sentencia de La Mita."
      );
    }

    const existing = store.identities[fp] || {
      fingerprint: fp,
      keyId: fp.slice(-16),
      alias: `SANCIONADO_${fp.slice(-6)}`,
      publicKeyArmored: "",
      endorsements: [],
      guildId: null,
      banned: false,
      registeredAt: new Date().toISOString()
    };

    const prevRequired =
      existing.trustState === TRUST_STATES.MITA && existing.mita
        ? Number(existing.mita.requiredChunks16KB) || 0
        : 0;
    const prevCompleted =
      existing.trustState === TRUST_STATES.MITA && existing.mita
        ? Number(existing.mita.completedChunks16KB) || 0
        : 0;

    const normalizedTargets = normalizeHashesList(targetInfoHashes);
    const mergedTargets =
      existing.trustState === TRUST_STATES.MITA && Array.isArray(existing.mita?.targetInfoHashes)
        ? Array.from(new Set([...existing.mita.targetInfoHashes, ...normalizedTargets]))
        : normalizedTargets;

    existing.trustState = TRUST_STATES.MITA;
    existing.mita = {
      reason: String(reason || "PROTOCOL_FRAUD").trim(),
      requiredChunks16KB:
        prevRequired + Math.max(1, Math.round(Number(requiredChunks16KB) || CHUNKS_PER_GB)),
      completedChunks16KB: prevCompleted,
      targetInfoHashes: mergedTargets,
      issuedBy: issuerFp,
      assignedAt: new Date().toISOString()
    };
    existing.updatedAt = new Date().toISOString();

    store.identities[fp] = existing;
    saveStore();

    events.emit("mita:assigned", { fingerprint: fp, mita: { ...existing.mita } });
    return { ...existing };
  }

  function recordMitaWork(rawFingerprint, { infoHash = "", chunks16KB = 0 } = {}) {
    const fp = normalizePgpFingerprint(rawFingerprint);
    const deltaChunks = Number(chunks16KB) || 0;
    if (!fp || deltaChunks <= 0) return null;

    const record = store.identities[fp];
    if (!record || record.trustState !== TRUST_STATES.MITA || !record.mita) {
      return null;
    }

    const targets = record.mita.targetInfoHashes;
    if (Array.isArray(targets) && targets.length > 0) {
      const cleanHash = String(infoHash || "").trim().toLowerCase();
      if (!cleanHash || !targets.includes(cleanHash)) {
        return {
          credited: false,
          reason: "INFOHASH_NOT_IN_MITA_SCOPE",
          remainingChunks16KB: Math.max(
            0,
            record.mita.requiredChunks16KB - record.mita.completedChunks16KB
          )
        };
      }
    }

    record.mita.completedChunks16KB += deltaChunks;
    record.updatedAt = new Date().toISOString();
    dirty = true;

    if (record.mita.completedChunks16KB >= record.mita.requiredChunks16KB) {
      const completedRecord = {
        fingerprint: fp,
        reason: record.mita.reason,
        requiredChunks16KB: record.mita.requiredChunks16KB,
        completedChunks16KB: Math.round(record.mita.completedChunks16KB),
        assignedAt: record.mita.assignedAt,
        completedAt: new Date().toISOString()
      };

      record.trustState = TRUST_STATES.ALLY;
      record.mita = null;
      store.completedMitas.push(completedRecord);
      if (store.completedMitas.length > MAX_COMPLETED_MITA_HISTORY) {
        store.completedMitas = store.completedMitas.slice(-MAX_COMPLETED_MITA_HISTORY);
      }
      saveStore();

      events.emit("mita:completed", completedRecord);
      return {
        credited: true,
        rehabilitated: true,
        newTrustState: TRUST_STATES.ALLY,
        remainingChunks16KB: 0
      };
    }

    saveStore();
    return {
      credited: true,
      rehabilitated: false,
      newTrustState: TRUST_STATES.MITA,
      remainingChunks16KB: Math.max(
        0,
        record.mita.requiredChunks16KB - record.mita.completedChunks16KB
      )
    };
  }

  function getTrustSummary() {
    const all = Object.values(store.identities);
    return {
      adminFingerprint: pinnedAdminFp,
      totalIdentities: all.length,
      minguerosCount: all.filter((i) => !i.banned && i.trustState === TRUST_STATES.MINGUERO).length,
      alliesCount: all.filter((i) => !i.banned && i.trustState === TRUST_STATES.ALLY).length,
      activeMitasCount: all.filter((i) => !i.banned && i.trustState === TRUST_STATES.MITA).length,
      bannedCount: all.filter((i) => Boolean(i.banned)).length,
      completedMitasTotal: store.completedMitas.length,
      guilds: Object.values(store.guilds)
    };
  }

  function flush() {
    if (dirty) {
      saveStore();
    }
  }

  return {
    events,
    registerPublicKey,
    revokeFingerprint,
    isFingerprintBanned,
    resolvePeerTrust,
    verifyCleartextSignature,
    verifyAdminCatalogManifest,
    registerMingaGuild,
    submitMingueroEndorsement,
    assignMitaSentence,
    recordMitaWork,
    getTrustSummary,
    flush
  };
}
/* ========================================================================
   PTQVI NODE — VERIFICADOR PGP, AVALES MINGUEROS Y REDENCIÓN LA MITA
   ubicacion: src/pgp/trust-verifier.js
   ======================================================================== */

import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import * as openpgp from "openpgp";
import {
  TRUST_STATES,
  WIRE_CHUNK_BYTES,
  normalizePgpFingerprint
} from "../p2p/wire-handshake.js";

const DEFAULT_ADMIN_FINGERPRINT = "43EDF890EE3FA07AA14A42033B17E4464CABCFB8";
const CHUNKS_PER_GB = (1024 * 1024 * 1024) / WIRE_CHUNK_BYTES; // 65,536 bloques de 16 KB = 1 GB

/**
 * Crea el motor de confianza PGP (Web of Trust + Mingueros + La Mita) para PTQVI.
 *
 * @param {Object} options
 * @param {string} [options.dataDir="./data"] - Directorio persistente del nodo
 * @param {string} [options.adminFingerprint] - Huella PGP maestra autorizada
 * @param {string} [options.adminPublicKeyArmored] - Bloque ASCII Armor opcional del admin
 * @param {number} [options.mingueroQuorum=2] - Firmas mínimas de Mingueros para avalar un nuevo miembro
 */
export function createPtqviTrustVerifier({
  dataDir = "./data",
  adminFingerprint = DEFAULT_ADMIN_FINGERPRINT,
  adminPublicKeyArmored = "",
  mingueroQuorum = 2
} = {}) {
  const events = new EventEmitter();
  const trustDbPath = path.resolve(dataDir, "pgp-trust.json");
  const pinnedAdminFp = normalizePgpFingerprint(adminFingerprint) || DEFAULT_ADMIN_FINGERPRINT;

  // Estructura persistente en disco
  let store = {
    updatedAt: new Date().toISOString(),
    adminFingerprint: pinnedAdminFp,
    // Map<fingerprint, IdentityTrustRecord>
    identities: {},
    // Map<guildId, MingaGuildRecord>
    guilds: {},
    // Historial auditable de redenciones de Mita completadas
    completedMitas: []
  };

  function loadStore() {
    try {
      if (fs.existsSync(trustDbPath)) {
        const raw = JSON.parse(fs.readFileSync(trustDbPath, "utf-8"));
        if (raw && typeof raw === "object") {
          store = {
            ...store,
            ...raw,
            identities: raw.identities || {},
            guilds: raw.guilds || {},
            completedMitas: Array.isArray(raw.completedMitas) ? raw.completedMitas : []
          };
        }
      }
    } catch (err) {
      console.warn(`[PTQVI PGP] No se pudo leer ${trustDbPath}, iniciando registro limpio:`, err.message);
    }
  }

  function saveStore() {
    store.updatedAt = new Date().toISOString();
    fs.mkdirSync(path.dirname(trustDbPath), { recursive: true });
    fs.writeFileSync(trustDbPath, JSON.stringify(store, null, 2), "utf-8");
  }

  loadStore();

  /* ----------------------------------------------------------------------
     1. GESTIÓN DE LLAVES PÚBLICAS Y CONSULTA DE ESTADO
     ---------------------------------------------------------------------- */

  async function registerPublicKey(armoredKey, { alias = "", initialRole = TRUST_STATES.ALLY } = {}) {
    const cleanArmored = String(armoredKey || "").trim();
    if (!cleanArmored.includes("BEGIN PGP PUBLIC KEY BLOCK")) {
      throw new Error("El bloque proporcionado no es una clave pública PGP válida (ASCII Armor).");
    }

    const parsedKey = await openpgp.readKey({ armoredKey: cleanArmored });
    const fp = normalizePgpFingerprint(parsedKey.getFingerprint());
    const userIds = parsedKey.getUserIDs();
    const resolvedAlias = alias || userIds[0] || `PGP_${fp.slice(-8)}`;

    const existing = store.identities[fp];
    store.identities[fp] = {
      fingerprint: fp,
      keyId: fp.slice(-16),
      alias: resolvedAlias,
      publicKeyArmored: cleanArmored,
      trustState: existing?.trustState || (fp === pinnedAdminFp ? TRUST_STATES.MINGUERO : initialRole),
      endorsements: existing?.endorsements || [], // Array de fingerprints de Mingueros que avalan
      guildId: existing?.guildId || null,
      mita: existing?.mita || null,
      registeredAt: existing?.registeredAt || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    saveStore();
    return store.identities[fp];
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
        trustState: TRUST_STATES.MINGUERO,
        isAdmin: true,
        mitaRemainingChunks: 0
      };
    }

    const record = store.identities[fp];
    if (!record) {
      return {
        fingerprint: fp,
        trustState: TRUST_STATES.ALLY,
        isAdmin: false,
        mitaRemainingChunks: 0
      };
    }

    const remaining = record.trustState === TRUST_STATES.MITA && record.mita
      ? Math.max(0, record.mita.requiredChunks16KB - record.mita.completedChunks16KB)
      : 0;

    return {
      fingerprint: fp,
      alias: record.alias,
      trustState: record.trustState,
      guildId: record.guildId,
      isAdmin: false,
      mitaRemainingChunks: remaining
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

    // Reunir llaves públicas candidatas (admin + identidades registradas)
    const candidateKeys = [];
    if (adminPublicKeyArmored) {
      try {
        candidateKeys.push(await openpgp.readKey({ armoredKey: adminPublicKeyArmored }));
      } catch {
        // Ignorar si no se proveyó clave del admin en opciones
      }
    }

    for (const idRecord of Object.values(store.identities)) {
      if (idRecord.publicKeyArmored) {
        try {
          candidateKeys.push(await openpgp.readKey({ armoredKey: idRecord.publicKeyArmored }));
        } catch {
          // Ignorar llave malformada
        }
      }
    }

    if (candidateKeys.length === 0) {
      throw new Error("No hay llaves públicas registradas en el nodo PTQVI para verificar la firma.");
    }

    const verification = await openpgp.verify({
      message: signedMessage,
      verificationKeys: candidateKeys
    });

    const sig = verification.signatures?.[0];
    if (!sig) {
      throw new Error("No se encontró una firma verificable en el paquete.");
    }

    await sig.verified;

    const matchedKey = candidateKeys.find((k) =>
      k.getKeys().some((sub) => sub.getKeyID().equals(sig.keyID))
    );
    const signerFp = matchedKey ? normalizePgpFingerprint(matchedKey.getFingerprint()) : "";

    if (Array.isArray(allowedSignerFingerprints) && allowedSignerFingerprints.length > 0) {
      const normalizedAllowed = allowedSignerFingerprints.map(normalizePgpFingerprint);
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

    // Sincronizar sanciones de Mita o gremios Mingueros si vienen declarados en el manifiesto
    if (Array.isArray(parsed.mitaSentences)) {
      for (const sentence of parsed.mitaSentences) {
        if (sentence.pgpFingerprint && sentence.requiredChunks16KB > 0) {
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

    const normalizedFounders = founderFingerprints
      .map(normalizePgpFingerprint)
      .filter(Boolean);

    store.guilds[cleanId] = {
      guildId: cleanId,
      name: name || cleanId.toUpperCase(),
      targetInfoHashes: targetInfoHashes.map((h) => String(h).toLowerCase()),
      members: normalizedFounders,
      createdAt: store.guilds[cleanId]?.createdAt || new Date().toISOString()
    };

    for (const fp of normalizedFounders) {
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
          registeredAt: new Date().toISOString()
        };
      } else {
        store.identities[fp].trustState = TRUST_STATES.MINGUERO;
        store.identities[fp].guildId = cleanId;
      }
    }

    saveStore();
    return store.guilds[cleanId];
  }

  /**
   * Registra un aval criptográfico firmado por un Minguero (o el Admin) hacia un candidato.
   * Al alcanzar el quórum (`mingueroQuorum`), el candidato asciende a `TRUST_MINGUERO`.
   */
  async function submitMingueroEndorsement({
    candidateFingerprint,
    endorserFingerprint,
    guildId,
    signedEndorsementPgp = ""
  }) {
    const candidateFp = normalizePgpFingerprint(candidateFingerprint);
    const endorserFp = normalizePgpFingerprint(endorserFingerprint);

    if (!candidateFp || !endorserFp) {
      throw new Error("Huellas PGP de candidato y avalador inválidas.");
    }
    if (candidateFp === endorserFp) {
      throw new Error("Un nodo no puede auto-avalarse como Minguero.");
    }

    const endorserTrust = resolvePeerTrust(endorserFp);
    if (!endorserTrust?.isAdmin && endorserTrust?.trustState !== TRUST_STATES.MINGUERO) {
      throw new Error(`El avalador (${endorserFp}) no tiene rango TRUST_MINGUERO.`);
    }

    if (signedEndorsementPgp) {
      await verifyCleartextSignature(signedEndorsementPgp, [endorserFp]);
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
        registeredAt: new Date().toISOString()
      };
    }

    const candidate = store.identities[candidateFp];
    if (candidate.trustState === TRUST_STATES.MITA) {
      throw new Error("El candidato tiene una condena de La Mita activa; debe completarla antes de ser Minguero.");
    }

    if (!candidate.endorsements.includes(endorserFp)) {
      candidate.endorsements.push(endorserFp);
    }

    // Promoción inmediata si avala el Admin o si se alcanza el quórum M-de-N de Mingueros
    const promoted = endorserTrust.isAdmin || candidate.endorsements.length >= mingueroQuorum;
    if (promoted) {
      candidate.trustState = TRUST_STATES.MINGUERO;
      if (guildId) {
        candidate.guildId = String(guildId).toLowerCase();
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
    return { promoted, candidate };
  }

  /* ----------------------------------------------------------------------
     4. LA MITA: CONDENA Y REDENCIÓN POR TRABAJO VERIFICABLE (16 KB)
     ---------------------------------------------------------------------- */

  /**
   * Impone una condena de La Mita a una identidad PGP (por fraude, suplantación o leeching).
   * Mientras esté en TRUST_MITA, sus cobros XNO quedan bloqueados hasta servir la cuota.
   */
  function assignMitaSentence(
    rawFingerprint,
    {
      reason = "PROTOCOL_FRAUD",
      requiredChunks16KB = CHUNKS_PER_GB, // Por defecto 1 GB (65,536 bloques de 16 KB)
      targetInfoHashes = [],
      issuedBy = pinnedAdminFp
    } = {}
  ) {
    const fp = normalizePgpFingerprint(rawFingerprint);
    if (!fp) throw new Error("Huella PGP inválida para asignar La Mita.");
    if (fp === pinnedAdminFp) throw new Error("No se puede sancionar la huella maestra del administrador.");

    const existing = store.identities[fp] || {
      fingerprint: fp,
      keyId: fp.slice(-16),
      alias: `SANCIONADO_${fp.slice(-6)}`,
      publicKeyArmored: "",
      endorsements: [],
      guildId: null,
      registeredAt: new Date().toISOString()
    };

    // Si ya tenía una Mita activa, acumula la nueva cuota de trabajo
    const prevRequired = existing.trustState === TRUST_STATES.MITA && existing.mita
      ? existing.mita.requiredChunks16KB
      : 0;
    const prevCompleted = existing.trustState === TRUST_STATES.MITA && existing.mita
      ? existing.mita.completedChunks16KB
      : 0;

    existing.trustState = TRUST_STATES.MITA;
    existing.mita = {
      reason,
      requiredChunks16KB: prevRequired + Math.max(1, Math.round(requiredChunks16KB)),
      completedChunks16KB: prevCompleted,
      targetInfoHashes: targetInfoHashes.map((h) => String(h).toLowerCase()),
      issuedBy: normalizePgpFingerprint(issuedBy),
      assignedAt: new Date().toISOString()
    };
    existing.updatedAt = new Date().toISOString();

    store.identities[fp] = existing;
    saveStore();

    events.emit("mita:assigned", { fingerprint: fp, mita: existing.mita });
    return existing;
  }

  /**
   * Acredita bloques de 16 KB servidos por un peer en Mita.
   * Si alcanza el 100% de la cuota, rehabilita automáticamente su estado a `TRUST_ALLY`.
   */
  function recordMitaWork(rawFingerprint, { infoHash = "", chunks16KB = 0 } = {}) {
    const fp = normalizePgpFingerprint(rawFingerprint);
    if (!fp || chunks16KB <= 0) return null;

    const record = store.identities[fp];
    if (!record || record.trustState !== TRUST_STATES.MITA || !record.mita) {
      return null;
    }

    // Si la condena exige sembrar bobinas específicas, validar que el infoHash coincida
    const targets = record.mita.targetInfoHashes;
    if (Array.isArray(targets) && targets.length > 0 && infoHash) {
      if (!targets.includes(String(infoHash).toLowerCase())) {
        return {
          credited: false,
          reason: "INFOHASH_NOT_IN_MITA_SCOPE",
          remainingChunks16KB: Math.max(0, record.mita.requiredChunks16KB - record.mita.completedChunks16KB)
        };
      }
    }

    record.mita.completedChunks16KB += chunks16KB;
    record.updatedAt = new Date().toISOString();

    // Verificar cumplimiento total de La Mita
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
      remainingChunks16KB: Math.max(0, record.mita.requiredChunks16KB - record.mita.completedChunks16KB)
    };
  }

  function getTrustSummary() {
    const all = Object.values(store.identities);
    return {
      adminFingerprint: pinnedAdminFp,
      totalIdentities: all.length,
      minguerosCount: all.filter((i) => i.trustState === TRUST_STATES.MINGUERO).length,
      alliesCount: all.filter((i) => i.trustState === TRUST_STATES.ALLY).length,
      activeMitasCount: all.filter((i) => i.trustState === TRUST_STATES.MITA).length,
      completedMitasTotal: store.completedMitas.length,
      guilds: Object.values(store.guilds)
    };
  }

  return {
    events,
    registerPublicKey,
    resolvePeerTrust,
    verifyCleartextSignature,
    verifyAdminCatalogManifest,
    registerMingaGuild,
    submitMingueroEndorsement,
    assignMitaSentence,
    recordMitaWork,
    getTrustSummary
  };
}
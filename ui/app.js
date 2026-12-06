/* ========================================================================
   PTQVI NODE — CICLO DE VIDA & ORQUESTACIÓN DE INTERFAZ (UI/APP.JS)
   ubicacion: ui/app.js
   ======================================================================== */

// 1. Tarifa base por defecto: 0.0000000001 XNO (1e-10 XNO) = 1e20 RAW por pieza de 16 KB
const DEFAULT_RAW_POR_PIEZA = 100000000000000000000n;
const RAW_PER_XNO = 1000000000000000000000000000000n; // 10^30 raw = 1 XNO
const PTQVI_API_BASE = window.PTQVI_API_BASE || "/api";
const MAX_DOM_LOG_LINES = 200;

let activeRawPorPieza = DEFAULT_RAW_POR_PIEZA;
window.RAW_POR_PIEZA = activeRawPorPieza;

window.appState = Object.assign(
  {
    nodeName: "PTQVI-NODE",
    apiConnected: false,
    adminToken: localStorage.getItem("ptqvi_admin_token") || "",
    myWallet: localStorage.getItem("nanflix_wallet") || "",
    hasNodeSeed: false,
    saldoWallet: 0,
    saldoWalletRaw: "0",
    boothShareLicensed: 0.4, // 40% seeders en política licenciada 50/40/10
    boothShareFree: 0.9,     // 90% seeders en política libre 0/90/10
    chunksRecibidos: 0,
    chunksEnviados: 0,
    montoAcumulado: 0,
    currentFilter: "todos",
    selectedInfoHash: "",
    activeDetailTab: "reproductor",
    precioPorPiezaXNO: 0.0000000001,
    tulpa: {
      stoneWebTorrent: false,
      stoneNanoRpc: false,
      stonePgp: false,
      flameBlueRouting: false,
      flameYellowAllies: false,
      hasNodeSeed: false
    },
    torrents: [],
    seederLogs: [],
    pgpSummary: {}
  },
  window.appState || {}
);

window.p2pStats = Object.assign(
  {
    chunksRecibidos: 0,
    gastosRaw: 0n,
    chunksEnviados: 0,
    ingresosRaw: 0n
  },
  window.p2pStats || {}
);

// Control de última lectura por torrent del demonio para acumular deltas sin pisar el histórico
const _demonioCursorPorHash = new Map();

function toSafeBigIntChunks(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0n;
  return BigInt(Math.round(num));
}

function getBoothShareNumerator(isLicensed) {
  const candidate = isLicensed
    ? window.appState?.boothShareLicensed
    : window.appState?.boothShareFree;
  const fallback = isLicensed ? 0.4 : 0.9;
  const parsed =
    candidate === null || candidate === undefined || candidate === ""
      ? fallback
      : Number(candidate);
  const ratio = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : fallback;
  return BigInt(Math.max(0, Math.round(ratio * 100))); // Base 100 (ej. 40n o 90n)
}

/**
 * Conversión exacta de BigInt (raw) a string XNO sin desbordar Number.MAX_SAFE_INTEGER.
 * Protegida con try/catch frente a cadenas no numéricas inesperadas.
 */
function rawToXnoString(rawBigInt, decimals = 11) {
  const safeDecimals = Math.max(0, Math.min(30, Number(decimals) || 11));
  try {
    const value =
      typeof rawBigInt === "bigint"
        ? rawBigInt
        : BigInt(String(rawBigInt ?? "0").trim() || "0");
    const isNegative = value < 0n;
    const abs = isNegative ? -value : value;

    const whole = abs / RAW_PER_XNO;
    const remainder = abs % RAW_PER_XNO;
    const fracFull = remainder.toString().padStart(30, "0").slice(0, safeDecimals);

    return safeDecimals > 0
      ? `${isNegative ? "-" : ""}${whole.toString()}.${fracFull}`
      : `${isNegative ? "-" : ""}${whole.toString()}`;
  } catch {
    return safeDecimals > 0 ? `0.${"0".repeat(safeDecimals)}` : "0";
  }
}

function rawToXnoNumber(rawBigInt, decimals = 11) {
  const parsed = Number(rawToXnoString(rawBigInt, decimals));
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Helper HTTP con timeout controlado para comunicarse con el demonio PTQVI (src/api/http-server.js)
 */
async function ptqviApiRequest(
  endpoint,
  { method = "GET", body = null, headers: extraHeaders = {}, timeoutMs } = {}
) {
  const headers = { ...extraHeaders };
  const adminToken =
    window.appState?.adminToken || localStorage.getItem("ptqvi_admin_token") || "";
  if (adminToken) {
    headers["X-PTQVI-Token"] = adminToken;
  }

  const isFormData = typeof FormData !== "undefined" && body instanceof FormData;
  const effectiveTimeout = Number(timeoutMs) || (isFormData ? 60000 : 8000);
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), effectiveTimeout);

  const options = { method, headers, signal: controller.signal };
  if (body !== null) {
    if (typeof body === "string") {
      headers["Content-Type"] = headers["Content-Type"] || "application/json";
      options.body = body;
    } else if (isFormData) {
      options.body = body;
    } else {
      headers["Content-Type"] = "application/json";
      options.body = JSON.stringify(body);
    }
  }

  try {
    const response = await fetch(`${PTQVI_API_BASE}${endpoint}`, options);
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.ok === false) {
      const err = new Error(data.error || `HTTP ${response.status}`);
      err.status = response.status;
      throw err;
    }
    return data;
  } catch (err) {
    if (err?.name === "AbortError") {
      throw new Error(`Tiempo de espera agotado (${effectiveTimeout}ms) en ${endpoint}`);
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Inicializa servicios de billetera Nano (delegando auto-pocket al demonio PTQVI)
 */
async function iniciarServiciosNanoWallet(walletOverride = null) {
  const walletActiva =
    walletOverride ||
    window.appState?.myWallet ||
    localStorage.getItem("nanflix_wallet");

  if (walletActiva) {
    window.appState.myWallet = walletActiva;
    localStorage.setItem("nanflix_wallet", walletActiva);
  }

  try {
    const res = await ptqviApiRequest("/nano/pocket", { method: "POST" });
    if (res.pocketedCount > 0) {
      registrarHandshakeLog(
        `💰 Nodo PTQVI embolsó ${res.pocketedCount} bloque(s) XNO pendientes.`,
        "exito"
      );
      await sincronizarConDemonioPtqvi();
    }
  } catch (err) {
    if (err?.status === 401) {
      registrarHandshakeLog(
        "🔒 Token administrativo requerido para ejecutar auto-pocket remoto.",
        "error"
      );
      return;
    }
    const passphrase = window.appState?.passphrase || "";
    if (walletActiva && typeof window.reclamarPendientesNano === "function") {
      window.reclamarPendientesNano(walletActiva, passphrase);
    }
  }
}

/**
 * Normaliza los objetos torrent provenientes de /api/torrents al contrato de la UI (11 decimales / deci-CHK)
 */
function normalizarTorrentsDesdeApi(rawList) {
  if (!Array.isArray(rawList)) return [];

  return rawList.map((t) => {
    const infoHash = String(t.infoHash || "").trim().toLowerCase();
    const rawProgress = Number(t.progress) || 0;
    const normalizedProgress =
      t.done === true ? 1 : rawProgress > 1 ? rawProgress / 100 : rawProgress;

    const upChunks = Math.max(0, Number(t.uploadedChunks16KB) || 0);
    const downChunks = Math.max(0, Number(t.downloadedChunks16KB) || 0);
    const isLicensed = Boolean(t.creatorWallet);
    const sharePct = getBoothShareNumerator(isLicensed);

    const estEarnedRaw = (activeRawPorPieza * toSafeBigIntChunks(upChunks) * sharePct) / 100n;
    const estSpentRaw = activeRawPorPieza * toSafeBigIntChunks(downChunks);

    const earnedXno =
      typeof t.earnedXno === "number" && Number.isFinite(t.earnedXno)
        ? t.earnedXno
        : rawToXnoNumber(estEarnedRaw, 11);
    const spentXno =
      typeof t.spentXno === "number" && Number.isFinite(t.spentXno)
        ? t.spentXno
        : rawToXnoNumber(estSpentRaw, 11);

    return {
      ...t,
      infoHash,
      progress: Math.min(1, Math.max(0, normalizedProgress)),
      downloadSpeed: Number(t.downloadSpeed) || (Number(t.downloadSpeedKB) || 0) * 1024,
      uploadSpeed: Number(t.uploadSpeed) || (Number(t.uploadSpeedKB) || 0) * 1024,
      uploadedBytes: Number(t.uploadedBytes) || upChunks * 16384,
      downloadedBytes: Number(t.downloadedBytes) || downChunks * 16384,
      earnedXno,
      spentXno,
      estimatedEarningsXNO: earnedXno
    };
  });
}

/**
 * Procesa los logs incrementales emitidos por seeder-engine.js hacia consola y panel visual
 */
let _lastSeederLogId = 0;
const UI_VISIBLE_STAGES = new Set([
  "MAGNET-ADD",
  "REPLICATING",
  "WIRE-CONNECT",
  "METADATA",
  "DOWNLOAD",
  "SEEDING",
  "MAGNET-ERR",
  "CLIENT",
  "BEP10"
]);

function procesarLogsDemonioPtqvi(rawLogs) {
  if (!Array.isArray(rawLogs) || rawLogs.length === 0) return;

  const maxIncomingId = rawLogs[rawLogs.length - 1]?.id || 0;
  if (maxIncomingId < _lastSeederLogId) {
    _lastSeederLogId = 0;
  }

  const newLogs = rawLogs.filter((entry) => Number(entry?.id) > _lastSeederLogId);
  if (newLogs.length === 0) return;

  for (const entry of newLogs) {
    _lastSeederLogId = Number(entry.id);
    const stage = String(entry.stage || "SEEDER").toUpperCase();
    const level = String(entry.level || "info").toLowerCase();
    const prefix = `[PTQVI NODE // ${stage}]`;

    if (level === "error") {
      console.error(prefix, entry.message, entry);
    } else if (level === "warn") {
      console.warn(prefix, entry.message, entry);
    } else if (level === "debug") {
      console.debug(prefix, entry.message, entry);
    } else {
      console.log(
        `%c${prefix}%c ${entry.message}`,
        "color:#10b981;font-weight:bold",
        "color:inherit",
        entry
      );
    }

    if (UI_VISIBLE_STAGES.has(stage)) {
      const uiTipo =
        level === "error"
          ? "error"
          : stage === "SEEDING" || stage === "WIRE-CONNECT"
          ? "exito"
          : "info";
      registrarHandshakeLog(`[${stage}] ${entry.message}`, uiTipo);
    }
  }

  window.appState.seederLogs = rawLogs.slice(-60);
  document.dispatchEvent(
    new CustomEvent("ptqvi:seeder-logs", {
      detail: { newLogs, logs: window.appState.seederLogs }
    })
  );
}

/**
 * Selecciona una bobina en el estado global y sincroniza panel de detalles y peers.
 * Limpia selectedInfoHash cuando el torrent desaparece o la lista queda vacía.
 */
let _isSelectingTorrent = false;

function seleccionarTorrent(infoHash, targetTab = null) {
  if (_isSelectingTorrent) return;
  const normalized = String(infoHash || "").trim().toLowerCase();

  _isSelectingTorrent = true;
  try {
    const torrentsList = Array.isArray(window.appState.torrents)
      ? window.appState.torrents
      : [];

    if (!normalized || torrentsList.length === 0) {
      window.appState.selectedInfoHash = "";
      const panelComponent = document.querySelector("nanflix-details-panel");
      if (panelComponent) {
        if (typeof panelComponent.mostrarDetalleTorrent === "function") {
          panelComponent.mostrarDetalleTorrent(null);
        } else if (typeof panelComponent.renderizar === "function") {
          panelComponent.renderizar(null);
        }
      }
      const peersComponent = document.querySelector("nanflix-peerwallets");
      if (peersComponent && typeof peersComponent.renderizar === "function") {
        peersComponent.renderizar([], "");
      }
      return;
    }

    const torrentObj =
      torrentsList.find((t) => t.infoHash === normalized) || null;

    if (!torrentObj && window.appState.apiConnected) {
      window.appState.selectedInfoHash = "";
    } else {
      window.appState.selectedInfoHash = normalized;
    }

    const activeHash = window.appState.selectedInfoHash;
    const panelComponent = document.querySelector("nanflix-details-panel");
    if (panelComponent) {
      if (typeof panelComponent.mostrarDetalleTorrent === "function") {
        panelComponent.mostrarDetalleTorrent(
          torrentObj || (activeHash ? { infoHash: activeHash } : null)
        );
      } else if (typeof panelComponent.renderizar === "function") {
        panelComponent.renderizar(torrentObj);
      }
    }

    const peersComponent = document.querySelector("nanflix-peerwallets");
    if (peersComponent && typeof peersComponent.renderizar === "function") {
      peersComponent.renderizar(torrentObj?.peers || [], torrentObj ? normalized : "");
    }

    if (targetTab && torrentObj) {
      cambiarTabDetalle(targetTab);
    }
  } finally {
    _isSelectingTorrent = false;
  }
}

/**
 * Cambia la pestaña activa en el panel inferior de detalles
 */
function cambiarTabDetalle(tabName) {
  const cleanTab = String(tabName || "").trim().toLowerCase();
  if (!cleanTab) return;

  window.appState.activeDetailTab = cleanTab;
  const panelComponent = document.querySelector("nanflix-details-panel");
  if (panelComponent) {
    if (typeof panelComponent.cambiarTab === "function") {
      panelComponent.cambiarTab(cleanTab);
      return;
    }
    if (typeof panelComponent.activarTab === "function") {
      panelComponent.activarTab(cleanTab);
      return;
    }
  }

  const tabBtn = document.querySelector(`[data-tab="${cleanTab}"]`);
  if (tabBtn && typeof tabBtn.click === "function") {
    tabBtn.click();
  }
}

/**
 * Sincroniza estado completo desde el demonio PTQVI (/api/status + /api/torrents)
 */
let _pollTimerId = null;
let _isSyncing = false;

function programarSiguienteSincronizacion(delayMs = 3000) {
  if (_pollTimerId) clearTimeout(_pollTimerId);
  _pollTimerId = setTimeout(() => {
    if (document.visibilityState === "visible") {
      sincronizarConDemonioPtqvi();
    } else {
      programarSiguienteSincronizacion(3000);
    }
  }, delayMs);
}

async function sincronizarConDemonioPtqvi() {
  if (_isSyncing) return;
  _isSyncing = true;
  let nextPollMs = 3000;

  try {
    const [statusRes, torrentsRes] = await Promise.allSettled([
      ptqviApiRequest("/status"),
      ptqviApiRequest("/torrents")
    ]);

    if (statusRes.status !== "fulfilled") {
      throw statusRes.reason || new Error("Sin respuesta de /api/status");
    }

    const statusData = statusRes.value;
    const torrentsData = torrentsRes.status === "fulfilled" ? torrentsRes.value : null;

    if (statusData.nano?.rawPerChunk16KB) {
      try {
        const parsedRaw = BigInt(String(statusData.nano.rawPerChunk16KB));
        if (parsedRaw > 0n) {
          activeRawPorPieza = parsedRaw;
          window.RAW_POR_PIEZA = parsedRaw;
          window.appState.precioPorPiezaXNO = rawToXnoNumber(parsedRaw, 11);
        }
      } catch {
        // Mantiene tarifa por defecto si no es BigInt válido
      }
    }

    const rawShareLic =
      statusData.nano?.seederShareLicensed ?? statusData.p2p?.seederShareLicensed;
    if (rawShareLic !== undefined && rawShareLic !== null && Number.isFinite(Number(rawShareLic))) {
      window.appState.boothShareLicensed = Number(rawShareLic);
    }

    const rawShareFree =
      statusData.nano?.seederShareFree ?? statusData.p2p?.seederShareFree;
    if (rawShareFree !== undefined && rawShareFree !== null && Number.isFinite(Number(rawShareFree))) {
      window.appState.boothShareFree = Number(rawShareFree);
    }

    const canSign = Boolean(statusData.nano?.hasNodeSeed ?? statusData.tulpa?.hasNodeSeed);
    const wasDisconnected = !window.appState.apiConnected;
    window.appState.apiConnected = true;
    window.appState.nodeName = statusData.nodeName || "PTQVI-NODE";
    window.appState.hasNodeSeed = canSign;
    window.appState.tulpa = {
      ...window.appState.tulpa,
      ...(statusData.tulpa || {}),
      hasNodeSeed: canSign
    };
    window.appState.pgpSummary = statusData.pgp || {};

    if (torrentsData) {
      window.appState.torrents = normalizarTorrentsDesdeApi(torrentsData.torrents);
      procesarLogsDemonioPtqvi(torrentsData.logs);
    }

    if (wasDisconnected) {
      registrarHandshakeLog(
        `🔥 Conectado a ${window.appState.nodeName} (Tracker WS + API HTTP activos).`,
        "exito"
      );
    }

    if (statusData.nano?.walletAddress) {
      window.appState.myWallet = statusData.nano.walletAddress;
      localStorage.setItem("nanflix_wallet", statusData.nano.walletAddress);
    }

    // Priorizar balanceRaw (BigInt exacto) para evitar truncamiento de decimales desde el servidor
    const rawBalanceStr = String(
      statusData.nano?.balanceRaw ?? statusData.nano?.saldoRaw ?? ""
    ).trim();
    if (/^\d+$/.test(rawBalanceStr)) {
      window.appState.saldoWalletRaw = rawBalanceStr;
      window.appState.saldoWallet = rawToXnoNumber(BigInt(rawBalanceStr), 11);
    } else if (
      statusData.nano?.balanceXno !== undefined &&
      statusData.nano?.balanceXno !== null &&
      Number.isFinite(Number(statusData.nano.balanceXno))
    ) {
      window.appState.saldoWallet = Number(statusData.nano.balanceXno);
    }

    // Acumular deltas incrementales desde la telemetría real del nodo sin sobrescribir el histórico de BD local
    const activeHashes = new Set();
    for (const t of window.appState.torrents) {
      const hash = t.infoHash;
      if (!hash) continue;
      activeHashes.add(hash);

      const upNow = Math.max(0, Number(t.uploadedChunks16KB) || 0);
      const downNow = Math.max(0, Number(t.downloadedChunks16KB) || 0);
      const prev = _demonioCursorPorHash.get(hash) || { up: 0, down: 0 };

      // Si el nodo reinició el torrent desde 0, tomar upNow como nuevo delta; si creció, tomar la diferencia
      const deltaUp = upNow >= prev.up ? upNow - prev.up : upNow;
      const deltaDown = downNow >= prev.down ? downNow - prev.down : downNow;

      _demonioCursorPorHash.set(hash, { up: upNow, down: downNow });

      if (deltaUp > 0) {
        registrarTransaccionP2P(hash, "upload", deltaUp);
      }
      if (deltaDown > 0) {
        registrarTransaccionP2P(hash, "download", deltaDown);
      }
    }

    // Limpiar cursores de torrents que ya fueron retirados del nodo (conservando su historial en p2pStats y localStorage)
    for (const trackedHash of _demonioCursorPorHash.keys()) {
      if (!activeHashes.has(trackedHash)) {
        _demonioCursorPorHash.delete(trackedHash);
      }
    }

    actualizarIndicadoresTulpaDOM();
    actualizarMetricasLiquidacion();
    sincronizarTablaTorrentsDOM(window.appState.torrents);

    // Si el modal de billetera está abierto, sincronizar su saldo e insignia firmante en vivo
    const walletModal = document.getElementById("modal-wallet");
    if (walletModal && !walletModal.classList.contains("hidden")) {
      document.querySelector("nanflix-modals")?._syncWalletModalFields?.();
    }

    if (window.appState.selectedInfoHash) {
      seleccionarTorrent(window.appState.selectedInfoHash);
    }
  } catch (err) {
    if (window.appState.apiConnected) {
      registrarHandshakeLog(`⚠️ Conexión perdida con demonio PTQVI: ${err.message}`, "error");
    }
    window.appState.apiConnected = false;
    nextPollMs = 6000;
    actualizarIndicadoresTulpaDOM();
  } finally {
    _isSyncing = false;
    programarSiguienteSincronizacion(nextPollMs);
  }
}

function actualizarIndicadoresTulpaDOM() {
  const headerComponent = document.querySelector("nanflix-header");
  if (headerComponent && typeof headerComponent.actualizarEstadoTulpa === "function") {
    headerComponent.actualizarEstadoTulpa(window.appState);
  }

  document.dispatchEvent(
    new CustomEvent("ptqvi:state-updated", { detail: { state: window.appState } })
  );
}

function sincronizarTablaTorrentsDOM(torrents) {
  document.dispatchEvent(
    new CustomEvent("ptqvi:torrents-updated", { detail: { torrents } })
  );
}

// 2. Inicialización Principal al Cargar el DOM
document.addEventListener("DOMContentLoaded", async () => {
  registrarHandshakeLog("⚡ [PTQVI UI] Inicializando consola de La Tulpa...", "info");

  if (typeof window.cargarSeedLocal === "function") {
    window.cargarSeedLocal();
  }

  hidratarEstadisticasDesdeBD();
  actualizarMetricasLiquidacion();

  await sincronizarConDemonioPtqvi();
  await iniciarServiciosNanoWallet();
});

document.addEventListener("ptqvi:torrent-selected", (e) => {
  const { infoHash, tab } = e.detail || {};
  if (!infoHash) return;
  const normalized = String(infoHash).trim().toLowerCase();
  if (window.appState.selectedInfoHash !== normalized || tab) {
    seleccionarTorrent(normalized, tab || null);
  }
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    sincronizarConDemonioPtqvi();
  }
});

window.addEventListener("beforeunload", () => {
  if (_pollTimerId) {
    clearTimeout(_pollTimerId);
    _pollTimerId = null;
  }
});

/**
 * Reconstruye p2pStats y appState a partir de la BD local guardada en localStorage
 */
function hidratarEstadisticasDesdeBD() {
  if (typeof window.obtenerBDTorrents !== "function") return;

  try {
    const db = window.obtenerBDTorrents();
    let acumuladoRecibidos = 0;
    let acumuladoEnviados = 0;
    let acumuladoGastosRaw = 0n;
    let acumuladoIngresosRaw = 0n;

    Object.values(db).forEach((item) => {
      if (!item) return;
      let gRaw = 0n;
      let iRaw = 0n;
      try {
        gRaw = BigInt(String(item.gastoRaw || "0").trim() || "0");
      } catch {
        gRaw = 0n;
      }
      try {
        iRaw = BigInt(String(item.gananciaRaw || "0").trim() || "0");
      } catch {
        iRaw = 0n;
      }

      if (gRaw > 0n && !item.gastoTotal) {
        item.gastoTotal = rawToXnoNumber(gRaw, 11);
      }
      if (iRaw > 0n && !item.gananciaTotal) {
        item.gananciaTotal = rawToXnoNumber(iRaw, 11);
      }

      acumuladoRecibidos += Number(item.piezasRecibidas) || 0;
      acumuladoEnviados += Number(item.piezasEnviadas) || 0;
      acumuladoGastosRaw += gRaw;
      acumuladoIngresosRaw += iRaw;
    });

    window.p2pStats.chunksRecibidos = acumuladoRecibidos;
    window.p2pStats.chunksEnviados = acumuladoEnviados;
    window.p2pStats.gastosRaw = acumuladoGastosRaw;
    window.p2pStats.ingresosRaw = acumuladoIngresosRaw;

    sincronizarAppState();
  } catch (err) {
    console.warn("⚠️ [PTQVI UI] No se pudo hidratar p2pStats desde BD local:", err);
  }
}

/**
 * Mantiene window.appState alineado con window.p2pStats
 */
function sincronizarAppState() {
  window.appState.chunksRecibidos = window.p2pStats.chunksRecibidos;
  window.appState.chunksEnviados = window.p2pStats.chunksEnviados;
  window.appState.montoAcumulado = rawToXnoNumber(window.p2pStats.gastosRaw, 11);
}

/**
 * 4. Punto único de entrada contable: actualiza RAM (BigInt) + Persistencia JSON
 */
function registrarTransaccionP2P(infoHash, tipo, piezas) {
  const numPiezas = Number(piezas) || 0;
  const cleanHash = String(infoHash || "").trim().toLowerCase();
  if (!cleanHash || !Number.isFinite(numPiezas) || numPiezas <= 0) return;

  const piezasEscaladas = BigInt(Math.round(numPiezas * 1000000));
  const torrentMeta = window.appState.torrents.find((t) => t.infoHash === cleanHash);
  const sharePct = getBoothShareNumerator(Boolean(torrentMeta?.creatorWallet));

  if (tipo === "upload") {
    const deltaRaw = (activeRawPorPieza * piezasEscaladas * sharePct) / 100000000n;
    window.p2pStats.chunksEnviados += numPiezas;
    window.p2pStats.ingresosRaw += deltaRaw;
  } else if (tipo === "download") {
    const deltaRaw = (activeRawPorPieza * piezasEscaladas) / 1000000n;
    window.p2pStats.chunksRecibidos += numPiezas;
    window.p2pStats.gastosRaw += deltaRaw;
  } else {
    return;
  }

  if (typeof window.registrarTransaccionBD === "function") {
    window.registrarTransaccionBD(cleanHash, tipo, numPiezas);
  } else if (
    typeof window.obtenerBDTorrents === "function" &&
    typeof window.guardarBDTorrents === "function"
  ) {
    const db = window.obtenerBDTorrents();
    if (!db[cleanHash]) {
      db[cleanHash] = {
        infoHash: cleanHash,
        gastoTotal: 0,
        gananciaTotal: 0,
        piezasRecibidas: 0,
        piezasEnviadas: 0,
        gastoRaw: "0",
        gananciaRaw: "0"
      };
    }
    const reg = db[cleanHash];
    if (tipo === "download") {
      const deltaRaw = (activeRawPorPieza * piezasEscaladas) / 1000000n;
      reg.piezasRecibidas = (Number(reg.piezasRecibidas) || 0) + numPiezas;
      reg.gastoRaw = (BigInt(reg.gastoRaw || "0") + deltaRaw).toString();
      reg.gastoTotal = rawToXnoNumber(BigInt(reg.gastoRaw), 11);
    } else {
      const deltaRaw = (activeRawPorPieza * piezasEscaladas * sharePct) / 100000000n;
      reg.piezasEnviadas = (Number(reg.piezasEnviadas) || 0) + numPiezas;
      reg.gananciaRaw = (BigInt(reg.gananciaRaw || "0") + deltaRaw).toString();
      reg.gananciaTotal = rawToXnoNumber(BigInt(reg.gananciaRaw), 11);
    }
    window.guardarBDTorrents(db);
  }

  sincronizarAppState();
  actualizarMetricasLiquidacion();
}

/**
 * 5. Sincroniza las métricas contables globales con el Web Component NanflixDetailsPanel
 */
function actualizarMetricasLiquidacion() {
  sincronizarAppState();

  const panelComponent = document.querySelector("nanflix-details-panel");
  const gastosStr = rawToXnoString(window.p2pStats.gastosRaw, 11);
  const ingresosStr = rawToXnoString(window.p2pStats.ingresosRaw, 11);

  if (panelComponent && typeof panelComponent.actualizarLiquidaciones === "function") {
    panelComponent.actualizarLiquidaciones({
      chunksRecibidos: window.p2pStats.chunksRecibidos,
      gastosXNO: Number(gastosStr),
      chunksEnviados: window.p2pStats.chunksEnviados,
      ingresosXNO: Number(ingresosStr)
    });
  } else {
    const elRecibidos =
      document.getElementById("stat-chunks-recibidos") ||
      document.getElementById("stat-piezas-total");
    const elGastos =
      document.getElementById("stat-gastos-xno") ||
      document.getElementById("stat-monto-liquidar");
    const elEnviados = document.getElementById("stat-chunks-enviados");
    const elIngresos = document.getElementById("stat-ingresos-xno");

    if (elRecibidos) elRecibidos.textContent = `${Math.round(window.p2pStats.chunksRecibidos)} chunks`;
    if (elGastos) elGastos.textContent = `${gastosStr} XNO`;
    if (elEnviados) elEnviados.textContent = `${Math.round(window.p2pStats.chunksEnviados)} chunks`;
    if (elIngresos) elIngresos.textContent = `${ingresosStr} XNO`;
  }
}

/**
 * 6. Logger visual unificado para Handshake, La Tulpa y Red Nano
 */
function registrarHandshakeLog(msg, tipo = "info") {
  const panelComponent = document.querySelector("nanflix-details-panel");

  if (panelComponent && typeof panelComponent.agregarLogHandshake === "function") {
    panelComponent.agregarLogHandshake(msg, tipo);
    return;
  }

  const log = document.getElementById("handshake-log") || document.getElementById("logs");
  if (log) {
    const div = document.createElement("div");
    div.className =
      tipo === "exito"
        ? "text-emerald-400"
        : tipo === "error"
        ? "text-rose-400"
        : "text-slate-400";
    div.textContent = `[${new Date().toLocaleTimeString()}] ${msg}`;
    log.appendChild(div);

    while (log.children.length > MAX_DOM_LOG_LINES) {
      log.removeChild(log.firstChild);
    }
    log.scrollTop = log.scrollHeight;
  }
}

// Exposición global limpia
window.ptqviApiRequest = ptqviApiRequest;
window.sincronizarConDemonioPtqvi = sincronizarConDemonioPtqvi;
window.seleccionarTorrent = seleccionarTorrent;
window.cambiarTabDetalle = cambiarTabDetalle;
window.registrarTransaccionP2P = registrarTransaccionP2P;
window.actualizarMetricasLiquidacion = actualizarMetricasLiquidacion;
window.registrarHandshakeLog = registrarHandshakeLog;
window.hidratarEstadisticasDesdeBD = hidratarEstadisticasDesdeBD;
window.iniciarServiciosNanoWallet = iniciarServiciosNanoWallet;
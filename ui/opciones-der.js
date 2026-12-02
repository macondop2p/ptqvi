/* ========================================================================
   PTQVI NODE — MENÚ CONTEXTUAL DE BOBINAS P2P Y DELEGACIÓN GLOBAL
   ubicacion: C:\xampp\htdocs\ptqvi\ui\opciones-der.js
   ======================================================================== */

window.selectedInfoHashContext = null;
let pendingDeleteConfirmHash = null;
let lastMenuOpenedTimestamp = 0;

/**
 * Cliente HTTP de respaldo si app.js (ES Module) no expuso window.ptqviApiRequest.
 */
async function callPtqviApi(endpoint, options = {}) {
  if (typeof window.ptqviApiRequest === "function") {
    return window.ptqviApiRequest(endpoint, options);
  }

  const token =
    window.appState?.adminToken || localStorage.getItem("ptqvi_admin_token") || "";
  const headers = {
    ...(token ? { "X-PTQVI-Token": token } : {}),
    ...(options.headers || {})
  };

  let body = options.body;
  if (body && typeof body === "object" && !(body instanceof FormData)) {
    headers["Content-Type"] = headers["Content-Type"] || "application/json";
    body = JSON.stringify(body);
  } else if (typeof body === "string") {
    headers["Content-Type"] = headers["Content-Type"] || "application/json";
  }

  const res = await fetch(`/api${endpoint}`, {
    ...options,
    headers,
    ...(body !== undefined ? { body } : {})
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

/**
 * Busca los datos de la bobina primero en el estado sincronizado del demonio PTQVI
 * y como respaldo en el cliente WebTorrent en navegador (window.wtClient).
 */
function obtenerTorrentContexto(infoHash) {
  if (!infoHash) return null;
  const normalized = String(infoHash).trim().toLowerCase();

  const daemonList = Array.isArray(window.appState?.torrents) ? window.appState.torrents : [];
  const fromDaemon = daemonList.find(
    (t) => String(t.infoHash || "").toLowerCase() === normalized
  );
  if (fromDaemon) return fromDaemon;

  if (window.wtClient && Array.isArray(window.wtClient.torrents)) {
    return (
      window.wtClient.torrents.find(
        (t) => String(t.infoHash || "").toLowerCase() === normalized
      ) || null
    );
  }
  return null;
}

/**
 * Vincula el delegado de clics sobre #torrent-context-menu una sola vez,
 * tanto si el elemento vino pre-renderizado en index.html como si se crea dinámicamente.
 */
function vincularEventosContextMenu(menu) {
  if (!menu || menu._ptqviContextBound) return;
  menu._ptqviContextBound = true;

  menu.addEventListener("click", (e) => {
    e.stopPropagation();
    const btn = e.target.closest("[data-context-action], [data-ctx-action]");
    if (!btn) return;
    const action =
      btn.getAttribute("data-context-action") || btn.getAttribute("data-ctx-action");
    ejecutarAccionContextMenu(action);
  });

  menu.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = Array.from(
      menu.querySelectorAll("button[data-context-action], button[data-ctx-action]")
    );
    if (items.length === 0) return;
    const currentIdx = items.indexOf(document.activeElement);
    const step = e.key === "ArrowDown" ? 1 : -1;
    const nextIdx =
      currentIdx === -1
        ? 0
        : (currentIdx + step + items.length) % items.length;
    items[nextIdx]?.focus();
  });
}

/**
 * Garantiza que #torrent-context-menu exista en el DOM con listeners limpios (CSP estricto).
 */
function asegurarElementoContextMenu() {
  let menu = document.getElementById("torrent-context-menu");

  if (!menu) {
    menu = document.createElement("div");
    menu.id = "torrent-context-menu";
    menu.setAttribute("role", "menu");
    menu.className =
      "fixed hidden z-50 bg-slate-900 border border-slate-700/80 rounded-lg shadow-2xl py-1 w-64 text-xs text-slate-200 font-sans";

    Object.assign(menu.style, {
      position: "fixed",
      zIndex: "9999",
      display: "none",
      minWidth: "248px",
      backgroundColor: "#0f172a",
      border: "1px solid rgba(51, 65, 85, 0.85)",
      borderRadius: "8px",
      boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.6)",
      padding: "4px 0",
      color: "#e2e8f0"
    });

    const items = [
      { action: "reproducir", label: "▶️ Proyectar / Reproducir", cls: "text-cyan-400 font-semibold" },
      { action: "guardar_archivo", label: "💾 Descargar Archivo Local", cls: "text-slate-200" },
      { action: "compartir", label: "🧲 Copiar Magnet Link (+Wallet)", cls: "text-amber-400" },
      { action: "copiar_infohash", label: "📋 Copiar InfoHash", cls: "text-slate-300" },
      { divider: true },
      { action: "pausar", label: "⏸️ Pausar Bobina", cls: "text-slate-300" },
      { action: "reanudar", label: "⏯️ Reanudar Bobina", cls: "text-emerald-400" },
      { action: "reannounce", label: "🔄 Forzar Re-Announce (Trackers)", cls: "text-slate-300" },
      { divider: true },
      { action: "ver_vale_nano", label: "🧾 Ver Liquidaciones XNO", cls: "text-emerald-400" },
      { action: "ver_creador", label: "👤 Ver Wallet del Autor", cls: "text-purple-300" },
      { divider: true },
      { action: "eliminar", label: "🗑️ Eliminar del Nodo", cls: "text-rose-400 font-semibold" }
    ];

    items.forEach((item) => {
      if (item.divider) {
        const hr = document.createElement("div");
        hr.className = "border-t border-slate-800 my-1";
        hr.style.borderTop = "1px solid #1e293b";
        hr.style.margin = "4px 0";
        menu.appendChild(hr);
        return;
      }

      const btn = document.createElement("button");
      btn.type = "button";
      btn.setAttribute("role", "menuitem");
      btn.setAttribute("data-context-action", item.action);
      btn.className = `w-full text-left px-3 py-1.5 hover:bg-slate-800 transition-colors flex items-center gap-2 ${item.cls}`;
      Object.assign(btn.style, {
        display: "flex",
        alignItems: "center",
        gap: "8px",
        width: "100%",
        textAlign: "left",
        padding: "6px 12px",
        background: "transparent",
        border: "none",
        color: "inherit",
        cursor: "pointer",
        fontSize: "12px"
      });
      btn.textContent = item.label;
      menu.appendChild(btn);
    });

    document.body.appendChild(menu);
  }

  vincularEventosContextMenu(menu);
  return menu;
}

/**
 * Normaliza parámetros tanto si se invoca como (event, infoHash) como (infoHash, event).
 */
function normalizarArgsContexto(arg1, arg2) {
  let ev = null;
  let hash = "";

  if (typeof arg1 === "string") {
    hash = arg1;
    if (arg2 && typeof arg2 === "object") ev = arg2;
  } else if (arg1 && typeof arg1 === "object") {
    ev = arg1;
    hash = typeof arg2 === "string" ? arg2 : "";
  }

  return { ev, hash: hash.trim().toLowerCase() };
}

function mostrarContextMenu(arg1, arg2) {
  const { ev, hash } = normalizarArgsContexto(arg1, arg2);

  if (ev) {
    if (typeof ev.preventDefault === "function") ev.preventDefault();
    if (typeof ev.stopPropagation === "function") ev.stopPropagation();
  }

  if (!hash) return;

  window.selectedInfoHashContext = hash;
  pendingDeleteConfirmHash = null;
  lastMenuOpenedTimestamp = performance.now();

  const menu = asegurarElementoContextMenu();

  const delBtn = menu.querySelector(
    '[data-context-action="eliminar"], [data-ctx-action="eliminar"]'
  );
  if (delBtn) delBtn.textContent = "🗑️ Eliminar del Nodo";

  const menuWidth = 256;
  const menuHeight = 350;
  let clientX = 140;
  let clientY = 140;

  if (ev && typeof ev.clientX === "number" && (ev.clientX > 0 || ev.clientY > 0)) {
    clientX = ev.clientX;
    clientY = ev.clientY;
  } else if (ev?.currentTarget?.getBoundingClientRect) {
    const rect = ev.currentTarget.getBoundingClientRect();
    clientX = rect.left;
    clientY = rect.bottom + 4;
  }

  const posX =
    clientX + menuWidth > window.innerWidth ? window.innerWidth - menuWidth - 10 : clientX;
  const posY =
    clientY + menuHeight > window.innerHeight ? window.innerHeight - menuHeight - 10 : clientY;

  menu.style.left = `${Math.max(10, posX)}px`;
  menu.style.top = `${Math.max(10, posY)}px`;
  menu.classList.remove("hidden");
  menu.style.display = "block";
}

function ocultarContextMenu() {
  pendingDeleteConfirmHash = null;
  const menu = document.getElementById("torrent-context-menu");
  if (menu) {
    menu.classList.add("hidden");
    menu.style.display = "none";
  }
}

/**
 * Extrae el infoHash recorriendo composedPath() (soporta filas <tr>, tarjetas y Shadow DOM).
 */
function extraerInfoHashDesdeEvento(event) {
  const path = typeof event.composedPath === "function" ? event.composedPath() : [event.target];

  for (const el of path) {
    if (!el || typeof el.getAttribute !== "function") continue;
    const attrHash = el.getAttribute("data-infohash") || el.dataset?.infohash;
    if (attrHash) return attrHash;

    if (el.id && el.id.startsWith("row-")) {
      return el.id.replace("row-", "");
    }
  }
  return "";
}

// Delegación global de clic derecho en tabla y Web Components
document.addEventListener("contextmenu", (event) => {
  const infoHash = extraerInfoHashDesdeEvento(event);
  if (infoHash) {
    mostrarContextMenu(event, infoHash);
  }
});

// Delegación global de botón de opciones (data-context-trigger) dentro o fuera de Shadow DOM
document.addEventListener("click", (event) => {
  const path = typeof event.composedPath === "function" ? event.composedPath() : [event.target];
  const triggerBtn = path.find(
    (el) => el && typeof el.hasAttribute === "function" && el.hasAttribute("data-context-trigger")
  );

  if (triggerBtn) {
    const infoHash =
      triggerBtn.getAttribute("data-context-trigger") || extraerInfoHashDesdeEvento(event);
    if (infoHash) {
      mostrarContextMenu(event, infoHash);
      return;
    }
  }

  // Evitar cierre inmediato si el menú acaba de abrirse en este mismo ciclo de evento
  if (performance.now() - lastMenuOpenedTimestamp < 60) return;

  const menu = document.getElementById("torrent-context-menu");
  if (menu && menu.style.display !== "none" && !path.includes(menu)) {
    ocultarContextMenu();
  }
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") ocultarContextMenu();
});

async function copiarTextoPortapapeles(texto, mensajeExito) {
  if (!texto) return;
  try {
    if (!navigator.clipboard?.writeText) {
      throw new Error("Clipboard API no disponible");
    }
    await navigator.clipboard.writeText(texto);
    window.registrarHandshakeLog?.(mensajeExito, "exito");
  } catch {
    window.registrarHandshakeLog?.(
      "⚠️ Portapapeles bloqueado por el navegador en este contexto.",
      "error"
    );
  }
}

function notificarSeleccionTabla(infoHash, tab = null) {
  if (window.appState) window.appState.selectedInfoHash = infoHash;

  if (typeof window.seleccionarTorrent === "function") {
    window.seleccionarTorrent(infoHash);
  } else if (typeof window.seleccionarTorrentTabla === "function") {
    window.seleccionarTorrentTabla(infoHash);
  }

  document.dispatchEvent(
    new CustomEvent("ptqvi:torrent-selected", {
      detail: { infoHash, tab }
    })
  );

  if (tab && typeof window.cambiarTabDetalle === "function") {
    window.cambiarTabDetalle(tab);
  }
}

async function ejecutarAccionContextMenu(accion) {
  const infoHash = window.selectedInfoHashContext;

  if (!infoHash) {
    ocultarContextMenu();
    return;
  }

  // Confirmación no bloqueante en dos clics para eliminación
  if (accion === "eliminar" && pendingDeleteConfirmHash !== infoHash) {
    pendingDeleteConfirmHash = infoHash;
    const menu = document.getElementById("torrent-context-menu");
    const delBtn = menu?.querySelector(
      '[data-context-action="eliminar"], [data-ctx-action="eliminar"]'
    );
    if (delBtn) delBtn.textContent = "⚠️ Clic de nuevo para confirmar";
    return;
  }

  ocultarContextMenu();
  const torrentObj = obtenerTorrentContexto(infoHash);

  switch (accion) {
    case "reproducir":
      notificarSeleccionTabla(infoHash, "reproductor");
      if (typeof window.reproducirTorrent === "function") {
        window.reproducirTorrent(infoHash);
      }
      break;

    case "guardar_archivo":
      if (typeof window.descargarArchivoTorrent === "function") {
        window.descargarArchivoTorrent(infoHash);
      } else if (torrentObj?.files?.length && typeof torrentObj.files[0].getBlobURL === "function") {
        torrentObj.files[0].getBlobURL((err, url) => {
          if (err) {
            window.registrarHandshakeLog?.("❌ Error al generar descarga local.", "error");
            return;
          }
          const a = document.createElement("a");
          a.href = url;
          a.download = torrentObj.files[0].name;
          document.body.appendChild(a);
          a.click();
          a.remove();
        });
      } else {
        window.registrarHandshakeLog?.(
          `📁 Archivo almacenado en el disco del nodo PTQVI (data/torrents/${infoHash.slice(0, 12)}...).`,
          "info"
        );
      }
      break;

    case "compartir": {
      const baseMagnet = torrentObj?.magnetURI || `magnet:?xt=urn:btih:${infoHash}`;
      const currentWallet =
        window.appState?.myWallet || localStorage.getItem("nanflix_wallet") || "";
      const hasCreatorParam = /(?:creator_wallet|creator)=/i.test(baseMagnet);
      const magnetFinal =
        hasCreatorParam || !currentWallet.startsWith("nano_")
          ? baseMagnet
          : `${baseMagnet}&creator_wallet=${encodeURIComponent(currentWallet)}`;

      await copiarTextoPortapapeles(magnetFinal, "📋 Magnet Link copiado al portapapeles.");
      break;
    }

    case "copiar_infohash":
      await copiarTextoPortapapeles(infoHash, `📋 InfoHash copiado: ${infoHash}`);
      break;

    case "pausar":
      try {
        await callPtqviApi("/torrents/pause", {
          method: "POST",
          body: { infoHash }
        });
        window.registrarHandshakeLog?.(
          `⏸️ Bobina pausada en el nodo (${infoHash.slice(0, 12)}...).`,
          "info"
        );
        await window.sincronizarConDemonioPtqvi?.();
      } catch (err) {
        window.registrarHandshakeLog?.(`❌ Error pausando bobina: ${err.message}`, "error");
      }
      break;

    case "reanudar":
      try {
        await callPtqviApi("/torrents/resume", {
          method: "POST",
          body: { infoHash }
        });
        window.registrarHandshakeLog?.(
          `⏯️ Bobina reanudada en el nodo (${infoHash.slice(0, 12)}...).`,
          "exito"
        );
        await window.sincronizarConDemonioPtqvi?.();
      } catch (err) {
        window.registrarHandshakeLog?.(`❌ Error reanudando bobina: ${err.message}`, "error");
      }
      break;

    case "reannounce":
      try {
        await callPtqviApi("/torrents/reannounce", {
          method: "POST",
          body: { infoHash }
        });
        window.registrarHandshakeLog?.(
          `🔄 Re-announce enviado a trackers (${infoHash.slice(0, 12)}...).`,
          "exito"
        );
        await window.sincronizarConDemonioPtqvi?.();
      } catch (err) {
        window.registrarHandshakeLog?.(`⚠️ Re-announce: ${err.message}`, "error");
      }
      break;

    case "ver_vale_nano":
      notificarSeleccionTabla(infoHash, "liquidaciones");
      break;

    case "ver_creador": {
      const peersMap = window.torrentPeerWallets?.get(infoHash);
      let creatorWallet =
        torrentObj?.creatorWallet || peersMap?.get("creator")?.wallet || "";

      if (!creatorWallet && torrentObj?.magnetURI) {
        const match = String(torrentObj.magnetURI).match(
          /(?:creator_wallet=|creator=)((?:nano|xrb)_[13][13456789abcdefghijkmnopqrstuwxyz]{59})/i
        );
        if (match) creatorWallet = match[1].toLowerCase();
      }

      window.registrarHandshakeLog?.(
        creatorWallet
          ? `👤 Wallet Autor (${infoHash.slice(0, 10)}...): ${creatorWallet}`
          : `👤 Sin wallet de autor (Obra libre — reparto 90% Cabina / 10% Teatro).`,
        "info"
      );
      break;
    }

    case "eliminar":
      try {
        await callPtqviApi("/torrents/remove_torrent", {
          method: "POST",
          body: { infoHash, deleteFiles: false }
        });
        window.registrarHandshakeLog?.(
          `🗑️ Bobina eliminada del nodo PTQVI (${infoHash.slice(0, 12)}...).`,
          "info"
        );
        await window.sincronizarConDemonioPtqvi?.();
      } catch (err) {
        window.registrarHandshakeLog?.(`❌ Error eliminando bobina: ${err.message}`, "error");
      }
      break;
  }
}

// Exposición global compatible con torrents-table.js y legado
window.mostrarContextMenu = mostrarContextMenu;
window.abrirMenuContextualTorrent = mostrarContextMenu;
window.ocultarContextMenu = ocultarContextMenu;
window.ejecutarAccionContextMenu = ejecutarAccionContextMenu;
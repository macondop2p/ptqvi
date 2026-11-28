/* ========================================================================
   PTQVI NODE — MENÚ CONTEXTUAL DE BOBINAS P2P Y DELEGACIÓN GLOBAL
   ubicacion: C:\xampp\htdocs\ptqvi\ui\opciones-der.js
   ======================================================================== */

window.selectedInfoHashContext = null;
let pendingDeleteConfirmHash = null;

/**
 * Busca los datos de la bobina primero en el estado sincronizado del demonio PTQVI
 * y como respaldo en el cliente WebTorrent en navegador (window.wtClient).
 */
function obtenerTorrentContexto(infoHash) {
  if (!infoHash) return null;
  const normalized = String(infoHash).toLowerCase();

  const daemonList = Array.isArray(window.appState?.torrents) ? window.appState.torrents : [];
  const fromDaemon = daemonList.find((t) => String(t.infoHash || "").toLowerCase() === normalized);
  if (fromDaemon) return fromDaemon;

  return window.wtClient?.get(normalized) || null;
}

/**
 * Garantiza que #torrent-context-menu exista en el DOM con listeners limpios (CSP estricto).
 */
function asegurarElementoContextMenu() {
  let menu = document.getElementById("torrent-context-menu");
  if (menu) return menu;

  menu = document.createElement("div");
  menu.id = "torrent-context-menu";
  menu.role = "menu";
  menu.className = "fixed hidden z-50 bg-slate-900 border border-slate-700/80 rounded-lg shadow-2xl py-1 w-60 text-xs text-slate-200 font-sans";

  const items = [
    { action: "reproducir", label: "▶️ Proyectar / Reproducir", cls: "text-cyan-400 font-semibold" },
    { action: "guardar_archivo", label: "💾 Descargar Archivo Local", cls: "text-slate-200" },
    { action: "compartir", label: "🧲 Copiar Magnet Link (+Wallet)", cls: "text-amber-400" },
    { action: "copiar_infohash", label: "📋 Copiar InfoHash", cls: "text-slate-300" },
    { divider: true },
    { action: "pausar", label: "⏸️ Pausar Bobina", cls: "text-slate-300" },
    { action: "reanudar", label: "⏯️ Reanudar Bobina", cls: "text-emerald-400" },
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
      menu.appendChild(hr);
      return;
    }

    const btn = document.createElement("button");
    btn.type = "button";
    btn.role = "menuitem";
    btn.setAttribute("data-context-action", item.action);
    btn.className = `w-full text-left px-3 py-1.5 hover:bg-slate-800 transition-colors flex items-center gap-2 ${item.cls}`;
    btn.textContent = item.label;
    menu.appendChild(btn);
  });

  menu.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-context-action]");
    if (!btn) return;
    const action = btn.getAttribute("data-context-action");
    ejecutarAccionContextMenu(action);
  });

  document.body.appendChild(menu);
  return menu;
}

function mostrarContextMenu(event, infoHash) {
  if (event) {
    event.preventDefault();
    event.stopPropagation();
  }

  if (!infoHash) return;
  window.selectedInfoHashContext = String(infoHash).toLowerCase();
  pendingDeleteConfirmHash = null;

  const menu = asegurarElementoContextMenu();

  // Restaurar etiqueta de eliminación por si quedó pendiente de confirmación previa
  const delBtn = menu.querySelector('[data-context-action="eliminar"]');
  if (delBtn) delBtn.textContent = "🗑️ Eliminar del Nodo";

  const menuWidth = 244;
  const menuHeight = 330;
  const clientX = event ? event.clientX : 120;
  const clientY = event ? event.clientY : 120;

  const posX = clientX + menuWidth > window.innerWidth ? window.innerWidth - menuWidth - 10 : clientX;
  const posY = clientY + menuHeight > window.innerHeight ? window.innerHeight - menuHeight - 10 : clientY;

  menu.style.left = `${Math.max(10, posX)}px`;
  menu.style.top = `${Math.max(10, posY)}px`;
  menu.classList.remove("hidden");
}

function ocultarContextMenu() {
  pendingDeleteConfirmHash = null;
  const menu = document.getElementById("torrent-context-menu");
  if (menu && !menu.classList.contains("hidden")) {
    menu.classList.add("hidden");
  }
}

// Delegación global de clic derecho (soporta filas data-infohash y legacy row-*)
document.addEventListener("contextmenu", (event) => {
  const path = event.composedPath ? event.composedPath() : [];
  let row = path.find(
    (el) =>
      el?.tagName === "TR" &&
      (el.hasAttribute("data-infohash") || (el.id && el.id.startsWith("row-")))
  );

  if (!row && event.target?.closest) {
    row = event.target.closest("tr[data-infohash], tr[id^='row-']");
  }

  if (row) {
    const infoHash = row.getAttribute("data-infohash") || row.id.replace("row-", "");
    mostrarContextMenu(event, infoHash);
  }
});

// Cierre automático al hacer clic fuera o presionar Escape
document.addEventListener("click", (e) => {
  const menu = document.getElementById("torrent-context-menu");
  if (menu && !menu.contains(e.target)) {
    ocultarContextMenu();
  }
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") ocultarContextMenu();
});

async function copiarTextoPortapapeles(texto, mensajeExito) {
  if (!texto) return;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(texto);
    } else {
      const helper = document.createElement("textarea");
      helper.value = texto;
      helper.setAttribute("readonly", "");
      helper.style.position = "fixed";
      helper.style.opacity = "0";
      document.body.appendChild(helper);
      helper.select();
      document.execCommand("copy");
      helper.remove();
    }
    window.registrarHandshakeLog?.(mensajeExito, "exito");
  } catch {
    window.registrarHandshakeLog?.("⚠️ No se pudo acceder al portapapeles.", "error");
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
    const delBtn = menu?.querySelector('[data-context-action="eliminar"]');
    if (delBtn) delBtn.textContent = "⚠️ Clic de nuevo para confirmar";
    return;
  }

  ocultarContextMenu();
  const torrentObj = obtenerTorrentContexto(infoHash);

  switch (accion) {
    case "reproducir":
      if (window.appState) window.appState.selectedInfoHash = infoHash;
      if (typeof window.seleccionarTorrent === "function") {
        window.seleccionarTorrent(infoHash);
      } else if (typeof window.reproducirTorrent === "function") {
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
        if (typeof window.ptqviApiRequest === "function") {
          await window.ptqviApiRequest(`/torrents/${encodeURIComponent(infoHash)}/pause`, { method: "POST" });
          window.registrarHandshakeLog?.(`⏸️ Bobina pausada en el nodo (${infoHash.slice(0, 12)}...).`, "info");
          await window.sincronizarConDemonioPtqvi?.();
        } else if (typeof window.pausarTorrent === "function") {
          window.pausarTorrent(infoHash);
        }
      } catch (err) {
        window.registrarHandshakeLog?.(`❌ Error pausando bobina: ${err.message}`, "error");
      }
      break;

    case "reanudar":
      try {
        if (typeof window.ptqviApiRequest === "function") {
          await window.ptqviApiRequest(`/torrents/${encodeURIComponent(infoHash)}/resume`, { method: "POST" });
          window.registrarHandshakeLog?.(`⏯️ Bobina reanudada en el nodo (${infoHash.slice(0, 12)}...).`, "exito");
          await window.sincronizarConDemonioPtqvi?.();
        } else if (typeof window.reanudarTorrent === "function") {
          window.reanudarTorrent(infoHash);
        }
      } catch (err) {
        window.registrarHandshakeLog?.(`❌ Error reanudando bobina: ${err.message}`, "error");
      }
      break;

    case "ver_vale_nano":
      if (window.appState) window.appState.selectedInfoHash = infoHash;
      if (typeof window.seleccionarTorrentTabla === "function") window.seleccionarTorrentTabla(infoHash);
      if (typeof window.cambiarTabDetalle === "function") window.cambiarTabDetalle("liquidaciones");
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
        if (typeof window.ptqviApiRequest === "function") {
          await window.ptqviApiRequest(`/torrents/${encodeURIComponent(infoHash)}`, { method: "DELETE" });
          window.registrarHandshakeLog?.(`🗑️ Bobina eliminada del nodo PTQVI (${infoHash.slice(0, 12)}...).`, "info");
          await window.sincronizarConDemonioPtqvi?.();
        } else if (typeof window.eliminarTorrent === "function") {
          window.eliminarTorrent(infoHash);
        }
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
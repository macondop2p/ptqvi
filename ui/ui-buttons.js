/* ========================================================================
   PTQVI NODE — CONTROLADORES DE INTERFAZ Y EVENTOS DE BOTONES
   ubicacion: C:\xampp\htdocs\ptqvi\ui\ui-buttons.js
   ======================================================================== */

// 1. Control de Modales (Apertura, Cierre y Sincronización ARIA)
function abrirModal(id) {
  const modal = document.getElementById(id);
  if (!modal) {
    window.registrarHandshakeLog?.(`⚠️ Modal '${id}' no encontrado en el DOM.`, "error");
    return;
  }

  modal.classList.remove("hidden");
  modal.classList.add("flex");
  modal.setAttribute("aria-hidden", "false");

  if (id === "modal-wallet") {
    const addrInput = document.getElementById("custody-address");
    const tokenInput = document.getElementById("nano-api-key");
    if (addrInput) addrInput.value = window.appState?.myWallet || "nano_sin_configurar";
    if (tokenInput) tokenInput.value = localStorage.getItem("ptqvi_admin_token") || "";
  }
}

function cerrarModal(id) {
  const modal = document.getElementById(id);
  if (!modal) return;
  modal.classList.add("hidden");
  modal.classList.remove("flex");
  modal.setAttribute("aria-hidden", "true");
}

// 2. Control de Pestañas Principales (Navegación General / Tabs)
function switchTab(tab) {
  const tabs = ["viewer", "creator", "wallet"];
  const activeStyles = {
    viewer: "px-4 py-2 rounded-lg font-semibold bg-cyan-950/80 text-cyan-400 border border-slate-700/80 transition-colors",
    creator: "px-4 py-2 rounded-lg font-semibold bg-amber-950/80 text-amber-400 border border-slate-700/80 transition-colors",
    wallet: "px-4 py-2 rounded-lg font-semibold bg-purple-950/80 text-purple-300 border border-slate-700/80 transition-colors"
  };

  tabs.forEach((t) => {
    const viewEl = document.getElementById(`view-${t}`);
    const btnEl = document.getElementById(`tab-btn-${t}`);
    const isSelected = t === tab;

    if (viewEl) viewEl.classList.toggle("hidden", !isSelected);
    if (btnEl) {
      btnEl.setAttribute("aria-pressed", String(isSelected));
      btnEl.className = isSelected
        ? activeStyles[t]
        : "px-4 py-2 rounded-lg font-semibold text-slate-400 hover:bg-slate-800 transition-colors";
    }
  });
}

// 3. Control de Pestañas del Panel de Detalles Inferior
function cambiarTabDetalle(tab) {
  const panelComponent = document.querySelector("nanflix-details-panel");
  if (panelComponent && typeof panelComponent.activarPestana === "function") {
    panelComponent.activarPestana(tab);
    return;
  }

  const tabs = ["reproductor", "liquidaciones", "peers"];
  tabs.forEach((t) => {
    const btn = document.getElementById(`tab-btn-${t}`);
    const content = document.getElementById(`tab-content-${t}`);
    const isActive = t === tab;

    if (btn) {
      btn.setAttribute("aria-selected", String(isActive));
      btn.classList.toggle("border-b-2", isActive);
      btn.classList.toggle("border-cyan-500", isActive);
      btn.classList.toggle("text-cyan-400", isActive);
      btn.classList.toggle("text-slate-400", !isActive);
    }
    if (content) {
      content.classList.toggle("hidden", !isActive);
    }
  });

  if (tab === "liquidaciones" && typeof window.actualizarMetricasLiquidacion === "function") {
    window.actualizarMetricasLiquidacion();
  }

  if (tab === "peers" && typeof window.renderizarTablaPeers === "function") {
    window.renderizarTablaPeers();
  }
}

// 4. Filtrado de Bobinas (Sincronizado con Sidebar y Tabla PTQVI)
function filtrarTorrents(criterio = "todos") {
  if (window.appState) {
    window.appState.currentFilter = criterio;
  }

  const activeClasses = ["bg-cyan-950/80", "border-slate-700/80", "text-cyan-400", "font-semibold"];
  const inactiveClasses = ["border-transparent", "text-slate-400", "hover:bg-slate-800"];

  document.querySelectorAll("[data-filter]").forEach((btn) => {
    const isMatch = btn.getAttribute("data-filter") === criterio;
    btn.setAttribute("aria-pressed", String(isMatch));
    if (isMatch) {
      btn.classList.remove(...inactiveClasses);
      btn.classList.add(...activeClasses);
    } else {
      btn.classList.remove(...activeClasses);
      btn.classList.add(...inactiveClasses);
    }
  });

  if (typeof window.renderizarTablaTorrents === "function") {
    window.renderizarTablaTorrents();
  }
}

// 5. Copiar Magnet Link al Portapapeles sin bloqueo
async function copiarMagnet() {
  const inputMagnet =
    document.getElementById("generated-magnet") ||
    document.getElementById("input-magnet-link");

  const magnetValue = inputMagnet?.value?.trim() || "";
  if (!magnetValue) {
    window.registrarHandshakeLog?.("⚠️ No hay ningún Magnet Link disponible para copiar.", "error");
    return;
  }

  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(magnetValue);
    } else {
      inputMagnet.select();
      document.execCommand("copy");
    }
    window.registrarHandshakeLog?.("📋 Magnet Link copiado al portapapeles.", "exito");
  } catch {
    window.registrarHandshakeLog?.("⚠️ No se pudo acceder al portapapeles del navegador.", "error");
  }
}

// 6. Procesar Entrada del Modal de Magnet (Nodo PTQVI + Respaldo WebTorrent)
async function procesarMagnetInput() {
  const input = document.getElementById("input-magnet-link");
  const roleSelect = document.getElementById("input-magnet-role");
  const magnetURI = input ? input.value.trim() : "";
  const role = roleSelect ? roleSelect.value : "REEL";

  if (!magnetURI || !magnetURI.startsWith("magnet:?xt=urn:btih:")) {
    window.registrarHandshakeLog?.("⚠️ Ingresa un enlace Magnet válido (magnet:?xt=urn:btih:...).", "error");
    return;
  }

  try {
    if (typeof window.ptqviApiRequest === "function") {
      const res = await window.ptqviApiRequest("/torrents/add", {
        method: "POST",
        body: { magnetURI, role }
      });
      window.registrarHandshakeLog?.(
        `🧲 Bobina añadida al nodo PTQVI: ${res.name} (${res.infoHash.slice(0, 12)}...)`,
        "exito"
      );
      if (input) input.value = "";
      cerrarModal("modal-magnet");
      await window.sincronizarConDemonioPtqvi?.();
      return;
    }

    if (typeof window.conectarTorrent === "function") {
      window.conectarTorrent(magnetURI);
      if (input) input.value = "";
      cerrarModal("modal-magnet");
    } else {
      window.registrarHandshakeLog?.("❌ Motor P2P no inicializado.", "error");
    }
  } catch (err) {
    window.registrarHandshakeLog?.(`❌ Error conectando Magnet: ${err.message}`, "error");
  }
}

// Exposición global
window.abrirModal = abrirModal;
window.cerrarModal = cerrarModal;
window.switchTab = switchTab;
window.cambiarTabDetalle = cambiarTabDetalle;
window.filtrarTorrents = filtrarTorrents;
window.copiarMagnet = copiarMagnet;
window.procesarMagnetInput = procesarMagnetInput;
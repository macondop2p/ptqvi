/* ========================================================================
   PTQVI NODE — TABLA PRINCIPAL DE BOBINAS P2P Y CONTABILIDAD NANO (XNO)
   ubicacion: C:\xampp\htdocs\ptqvi\ui\components\torrents-table.js
   ======================================================================== */

class NanflixTorrentsTable extends HTMLElement {
  static DEFAULT_PIECE_PRICE_XNO = 0.0000000001; // 1 CHK = 10^-10 XNO (16 KB)
  static CHKS_PER_XNO = 10_000_000_000;

  constructor() {
    super();
    this._initialized = false;
    this._pinnedEconHash = null;
    this._onTorrentsUpdated = () => this.renderizar();
    this._onDocumentClick = (e) => {
      if (!this._pinnedEconHash) return;
      if (!e.target.closest("[data-econ-cell]")) {
        this._pinnedEconHash = null;
        this._syncPinnedPopovers();
      }
    };
  }

  connectedCallback() {
    if (!this._initialized) {
      this.innerHTML = `
        <div class="overflow-x-auto w-full h-full">
          <table class="w-full text-left text-xs text-slate-300" aria-label="Bobinas P2P activas y contabilidad XNO">
            <thead class="bg-slate-900 sticky top-0 text-slate-400 uppercase font-semibold border-b border-slate-800 z-10">
              <tr>
                <th scope="col" class="p-2.5">Estado</th>
                <th scope="col" class="p-2.5">Nombre / InfoHash</th>
                <th scope="col" class="p-2.5">Progreso</th>
                <th scope="col" class="p-2.5">Peers</th>
                <th scope="col" class="p-2.5">Vel. Bajada</th>
                <th scope="col" class="p-2.5">Vel. Subida</th>
                <th scope="col" class="p-2.5">Ganancias (XNO / CHK)</th>
                <th scope="col" class="p-2.5 text-right">Acciones</th>
              </tr>
            </thead>
            <tbody id="torrents-table-body" class="font-mono"></tbody>
          </table>
        </div>`;

      this._bindEvents();
      this._initialized = true;
    }

    document.addEventListener("ptqvi:torrents-updated", this._onTorrentsUpdated);
    document.addEventListener("click", this._onDocumentClick);
    this.renderizar();
  }

  disconnectedCallback() {
    document.removeEventListener("ptqvi:torrents-updated", this._onTorrentsUpdated);
    document.removeEventListener("click", this._onDocumentClick);
  }

  _bindEvents() {
    const tbody = this.querySelector("#torrents-table-body");
    if (!tbody) return;

    tbody.addEventListener("click", async (e) => {
      // 1. Copiar Magnet Link
      const copyBtn = e.target.closest("[data-copy-magnet]");
      if (copyBtn) {
        e.stopPropagation();
        const magnet = copyBtn.getAttribute("data-copy-magnet") || "";
        if (magnet) {
          try {
            if (!navigator.clipboard?.writeText) {
              throw new Error("Clipboard API no disponible");
            }
            await navigator.clipboard.writeText(magnet);
            const prev = copyBtn.textContent;
            copyBtn.textContent = "✓";
            setTimeout(() => {
              copyBtn.textContent = prev;
            }, 1200);
            window.registrarHandshakeLog?.("📋 Magnet Link copiado al portapapeles.", "exito");
          } catch {
            window.registrarHandshakeLog?.(
              "⚠️ Portapapeles bloqueado por el navegador; copia desde el inspector.",
              "error"
            );
          }
        }
        return;
      }

      // 2. Fijar / alternar desglose económico XNO (11 decimales / deci-CHK)
      const econCell = e.target.closest("[data-econ-cell]");
      if (econCell) {
        e.stopPropagation();
        const hash = econCell.getAttribute("data-econ-cell") || "";
        this._pinnedEconHash = this._pinnedEconHash === hash ? null : hash;
        this._syncPinnedPopovers();
        return;
      }

      // 3. Menú contextual (botón ⋮)
      const menuBtn = e.target.closest("[data-context-trigger]");
      if (menuBtn) {
        const infoHash = menuBtn.getAttribute("data-context-trigger") || "";
        this._seleccionarFila(infoHash, false);
        if (typeof window.mostrarContextMenu === "function") {
          window.mostrarContextMenu(e, infoHash);
        }
        return;
      }

      // 4. Selección de fila
      const row = e.target.closest("tr[data-infohash]");
      if (!row) return;
      const infoHash = row.getAttribute("data-infohash");
      this._seleccionarFila(infoHash, true);
    });

    // Soporte de teclado (Enter / Espacio / Shift+F10 / ContextMenu)
    tbody.addEventListener("keydown", (e) => {
      const econCell = e.target.closest("[data-econ-cell]");
      if (econCell && (e.key === "Enter" || e.key === " ")) {
        e.preventDefault();
        e.stopPropagation();
        const hash = econCell.getAttribute("data-econ-cell") || "";
        this._pinnedEconHash = this._pinnedEconHash === hash ? null : hash;
        this._syncPinnedPopovers();
        return;
      }

      const row = e.target.closest("tr[data-infohash]");
      if (!row) return;
      const infoHash = row.getAttribute("data-infohash");

      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        this._seleccionarFila(infoHash, true);
      } else if ((e.shiftKey && e.key === "F10") || e.key === "ContextMenu") {
        e.preventDefault();
        this._seleccionarFila(infoHash, false);
        if (typeof window.mostrarContextMenu === "function") {
          const rect = row.getBoundingClientRect();
          window.mostrarContextMenu(
            {
              preventDefault() {},
              stopPropagation() {},
              clientX: Math.round(rect.left + 80),
              clientY: Math.round(rect.bottom)
            },
            infoHash
          );
        }
      }
    });

    tbody.addEventListener("contextmenu", (e) => {
      const row = e.target.closest("tr[data-infohash]");
      if (!row) return;
      const infoHash = row.getAttribute("data-infohash");
      this._seleccionarFila(infoHash, false);
    });
  }

  _syncPinnedPopovers() {
    const cells = this.querySelectorAll("[data-econ-cell]");
    cells.forEach((cell) => {
      const hash = cell.getAttribute("data-econ-cell");
      const popover = cell.querySelector("[data-econ-popover]");
      const isPinned = Boolean(this._pinnedEconHash && this._pinnedEconHash === hash);
      cell.setAttribute("aria-expanded", String(isPinned));
      if (popover) {
        popover.classList.toggle("hidden", !isPinned);
        popover.classList.toggle("block", isPinned);
      }
    });
  }

  _seleccionarFila(infoHash, shouldReRender = true) {
    if (!infoHash) return;
    const normalized = String(infoHash).trim().toLowerCase();

    if (window.appState) {
      window.appState.selectedInfoHash = normalized;
    }

    if (typeof window.seleccionarTorrent === "function") {
      window.seleccionarTorrent(normalized);
    }

    document.dispatchEvent(
      new CustomEvent("ptqvi:torrent-selected", {
        detail: { infoHash: normalized }
      })
    );

    if (shouldReRender) {
      this.renderizar();
    }
  }

  _formatXnoExact(value, decimals = 11) {
    const num = Number(value);
    if (!Number.isFinite(num) || num === 0) return "0.0000000000";
    const fixed11 = num.toFixed(decimals);
    return fixed11.endsWith("0") ? num.toFixed(10) : fixed11;
  }

  _formatChkFromXno(value) {
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) return "0 CHK";
    const chk = num * NanflixTorrentsTable.CHKS_PER_XNO;
    const formatted = Number.isInteger(chk) ? chk.toLocaleString("es-ES") : chk.toFixed(1);
    return `${formatted} CHK`;
  }

  _normalizarPorcentaje(torrent) {
    if (torrent.done === true) return 100;
    const raw = Number(torrent.progress);
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    const pct = raw <= 1 && !torrent.done ? raw * 100 : raw;
    return Math.min(100, Math.max(0, pct));
  }

  _formatearVelocidadDesdeTorrent(torrent, direction) {
    const kbVal =
      direction === "down" ? Number(torrent.downloadSpeedKB) : Number(torrent.uploadSpeedKB);
    if (Number.isFinite(kbVal)) {
      if (kbVal >= 1024) return `${(kbVal / 1024).toFixed(2)} MB/s`;
      if (kbVal >= 1) return `${kbVal.toFixed(1)} KB/s`;
      return `${Math.round(kbVal * 1024)} B/s`;
    }

    const bytesPerSec =
      direction === "down" ? Number(torrent.downloadSpeed) || 0 : Number(torrent.uploadSpeed) || 0;
    if (bytesPerSec >= 1048576) return `${(bytesPerSec / 1048576).toFixed(2)} MB/s`;
    if (bytesPerSec >= 1024) return `${(bytesPerSec / 1024).toFixed(1)} KB/s`;
    return `${Math.round(bytesPerSec)} B/s`;
  }

  _crearCeldaEconomiaUnificada({
    infoHash,
    isLicensed,
    boothSharePct,
    tarifaPieza,
    gastoBobinaXNO,
    gananciaPiezaCabina,
    gananciaGeneradaXNO,
    saldoGlobal
  }) {
    const td = document.createElement("td");
    td.className = "p-2.5 relative";

    const isPinned = Boolean(this._pinnedEconHash && this._pinnedEconHash === infoHash);

    const wrapper = document.createElement("div");
    wrapper.setAttribute("data-econ-cell", infoHash);
    wrapper.setAttribute("tabindex", "0");
    wrapper.setAttribute("role", "button");
    wrapper.setAttribute("aria-expanded", String(isPinned));
    wrapper.title = "Pasa el cursor o haz clic para ver gasto, ganancias y saldo exacto";
    wrapper.className =
      "group relative inline-flex items-center gap-1.5 cursor-pointer select-none tabular-nums focus:outline-none focus:ring-1 focus:ring-cyan-500/60 rounded px-1 py-0.5 -mx-1 hover:bg-slate-800/80";

    const mainVal = document.createElement("span");
    mainVal.className = "text-emerald-400 font-bold whitespace-nowrap";
    mainVal.textContent = `+${this._formatXnoExact(gananciaGeneradaXNO)} XNO`;

    const badgeInfo = document.createElement("span");
    badgeInfo.className =
      "text-[10px] text-slate-400 group-hover:text-cyan-300 border border-slate-700/80 rounded px-1 leading-tight";
    badgeInfo.textContent = "ⓘ";

    wrapper.appendChild(mainVal);
    wrapper.appendChild(badgeInfo);

    // Popover con desglose completo a 10–11 decimales + equivalente CHK
    const popover = document.createElement("div");
    popover.setAttribute("data-econ-popover", "true");
    popover.className = `${
      isPinned ? "block" : "hidden group-hover:block group-focus:block"
    } absolute right-0 top-full mt-1.5 z-30 min-w-[295px] rounded-lg bg-slate-950/95 border border-slate-700/90 shadow-2xl p-2.5 text-[11px] text-slate-200 backdrop-blur-sm`;

    const header = document.createElement("div");
    header.className =
      "flex items-center justify-between text-[10px] uppercase tracking-wider text-slate-400 pb-1.5 mb-1.5 border-b border-slate-800";
    header.innerHTML = `<span>Contabilidad XNO / CHK</span><span class="text-cyan-400">${
      isLicensed ? `Reparto ${boothSharePct}% Cabina` : `Reparto ${boothSharePct}% Libre`
    }</span>`;
    popover.appendChild(header);

    const rows = [
      {
        label: "Gasto / Pieza (16 KB):",
        value: `-${this._formatXnoExact(tarifaPieza)} XNO (${this._formatChkFromXno(tarifaPieza)})`,
        cls: "text-rose-400"
      },
      {
        label: "Gasto Acumulado:",
        value: `-${this._formatXnoExact(gastoBobinaXNO)} XNO`,
        cls: "text-rose-400"
      },
      {
        label: "Ganancia / Pieza:",
        value: `+${this._formatXnoExact(gananciaPiezaCabina)} XNO (${this._formatChkFromXno(gananciaPiezaCabina)})`,
        cls: "text-amber-400"
      },
      {
        label: "Ganancias Generadas:",
        value: `+${this._formatXnoExact(gananciaGeneradaXNO)} XNO (${this._formatChkFromXno(gananciaGeneradaXNO)})`,
        cls: "text-emerald-400 font-bold"
      },
      {
        label: "Saldo Wallet Nodo:",
        value: `${this._formatXnoExact(saldoGlobal)} XNO`,
        cls: "text-cyan-400 font-semibold",
        divider: true
      }
    ];

    rows.forEach((item) => {
      const line = document.createElement("div");
      line.className = item.divider
        ? "flex items-center justify-between gap-3 pt-1.5 mt-1.5 border-t border-slate-800 whitespace-nowrap"
        : "flex items-center justify-between gap-3 py-0.5 whitespace-nowrap";

      const lbl = document.createElement("span");
      lbl.className = "text-slate-400";
      lbl.textContent = item.label;

      const val = document.createElement("span");
      val.className = `${item.cls} tabular-nums`;
      val.textContent = item.value;

      line.appendChild(lbl);
      line.appendChild(val);
      popover.appendChild(line);
    });

    wrapper.appendChild(popover);
    td.appendChild(wrapper);
    return td;
  }

  renderizar(torrentsOverride, filterOverride) {
    const tbody = this.querySelector("#torrents-table-body");
    if (!tbody) return;

    const allTorrents = Array.isArray(torrentsOverride)
      ? torrentsOverride
      : Array.isArray(window.appState?.torrents)
      ? window.appState.torrents
      : [];

    const activeFilter = filterOverride || window.appState?.currentFilter || "todos";
    const selectedHash = String(window.appState?.selectedInfoHash || "").toLowerCase();
    const configuredPrice = Number(window.appState?.precioPorPiezaXNO);
    const tarifaPieza =
      Number.isFinite(configuredPrice) && configuredPrice > 0
        ? configuredPrice
        : NanflixTorrentsTable.DEFAULT_PIECE_PRICE_XNO;
    const saldoGlobal = Number(window.appState?.saldoWallet) || 0;

    const filtrados = allTorrents.filter((t) => {
      const pct = this._normalizarPorcentaje(t);
      const isDone = Boolean(t.done) || pct >= 100;
      const role = String(t.role || "").toUpperCase();

      if (activeFilter === "descargando") return !isDone;
      if (activeFilter === "sembrando") return isDone;
      if (activeFilter === "pausados") return Boolean(t.paused);
      if (activeFilter === "manifiestos") return role === "CATALOG_MANIFEST";
      return true;
    });

    tbody.textContent = "";

    if (filtrados.length === 0) {
      const emptyTr = document.createElement("tr");
      const emptyTd = document.createElement("td");
      emptyTd.colSpan = 8;
      emptyTd.className = "p-4 text-center text-slate-400";
      emptyTd.textContent =
        allTorrents.length === 0
          ? "No hay bobinas activas en el nodo PTQVI. Añade un Magnet o siembra un archivo."
          : `No hay bobinas en la vista "${activeFilter}".`;
      emptyTr.appendChild(emptyTd);
      tbody.appendChild(emptyTr);
      return;
    }

    const fragment = document.createDocumentFragment();

    filtrados.forEach((t) => {
      const infoHash = String(t.infoHash || "").toLowerCase();
      const isSelected = Boolean(selectedHash && selectedHash === infoHash);
      const pctNum = this._normalizarPorcentaje(t);
      const pctText = pctNum.toFixed(1);
      const isPaused = Boolean(t.paused);
      const isSeeding = Boolean(t.done) || pctNum >= 100;
      const isManifest = String(t.role || "").toUpperCase() === "CATALOG_MANIFEST";
      const isLicensed = Boolean(t.creatorWallet);
      const boothShareRatio = isLicensed
        ? Number(window.appState?.boothShareLicensed) || 0.4
        : Number(window.appState?.boothShareFree) || 0.9;
      const boothSharePct = Math.round(boothShareRatio * 100);

      const uploadedChunks16KB = Number.isFinite(Number(t.uploadedChunks16KB))
        ? Number(t.uploadedChunks16KB)
        : (Number(t.uploadedBytes || t.uploaded || 0)) / 16384;

      const downloadedChunks16KB = Number.isFinite(Number(t.downloadedChunks16KB))
        ? Number(t.downloadedChunks16KB)
        : (Number(t.downloadedBytes || t.downloaded || 0)) / 16384;

      const gananciaPiezaCabina = tarifaPieza * boothShareRatio;
      const gananciaGeneradaXNO =
        typeof t.earnedXno === "number"
          ? t.earnedXno
          : typeof t.estimatedEarningsXNO === "number"
          ? t.estimatedEarningsXNO
          : uploadedChunks16KB * gananciaPiezaCabina;

      const gastoBobinaXNO =
        typeof t.spentXno === "number" ? t.spentXno : downloadedChunks16KB * tarifaPieza;

      const tr = document.createElement("tr");
      tr.setAttribute("data-infohash", infoHash);
      tr.setAttribute("tabindex", "0");
      tr.setAttribute("aria-selected", String(isSelected));
      tr.className = isSelected
        ? "bg-cyan-950/80 border-b border-slate-700/80 cursor-pointer transition-colors"
        : "hover:bg-slate-800 border-b border-slate-800 cursor-pointer transition-colors";

      // 1. Estado
      const tdEstado = document.createElement("td");
      if (isPaused) {
        tdEstado.className = "p-2.5 text-amber-400 font-bold";
        tdEstado.textContent = "⏸️ Pausada";
      } else if (isSeeding) {
        tdEstado.className = "p-2.5 text-emerald-400 font-bold";
        tdEstado.textContent = "⬆️ Sembrando";
      } else {
        tdEstado.className = "p-2.5 text-cyan-400 font-bold";
        tdEstado.textContent = "⬇️ Bajando";
      }

      // 2. Nombre / InfoHash + Botón copiar Magnet
      const tdNombre = document.createElement("td");
      tdNombre.className = "p-2.5";

      const titleRow = document.createElement("div");
      titleRow.className = "flex items-center gap-2";

      const badgeRole = document.createElement("span");
      badgeRole.className = isManifest ? "text-purple-300 font-bold" : "text-amber-400";
      badgeRole.textContent = isManifest ? "[PGP]" : "[REEL]";

      const nameSpan = document.createElement("span");
      nameSpan.className = "text-slate-100 font-semibold";
      nameSpan.textContent = String(t.name || infoHash || "Bobina sin nombre");

      titleRow.appendChild(badgeRole);
      titleRow.appendChild(nameSpan);

      if (t.magnetURI) {
        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.setAttribute("data-copy-magnet", String(t.magnetURI));
        copyBtn.title = "Copiar Magnet Link";
        copyBtn.setAttribute("aria-label", "Copiar Magnet Link");
        copyBtn.className =
          "bg-slate-800 hover:bg-slate-700 text-cyan-400 px-1.5 py-0.5 rounded border border-slate-700/80";
        copyBtn.textContent = "📋";
        titleRow.appendChild(copyBtn);
      }

      const hashSub = document.createElement("div");
      hashSub.className = "text-slate-400";
      hashSub.textContent = infoHash ? `${infoHash.slice(0, 16)}...` : "hash pendiente";

      tdNombre.appendChild(titleRow);
      tdNombre.appendChild(hashSub);

      // 3. Progreso
      const tdProgreso = document.createElement("td");
      tdProgreso.className = "p-2.5 text-slate-200";
      tdProgreso.textContent = `${pctText}%`;

      // 4. Peers
      const tdPeers = document.createElement("td");
      tdPeers.className = "p-2.5 text-cyan-400 font-bold";
      const peersCount = Array.isArray(t.peers) ? t.peers.length : Number(t.numPeers) || 0;
      tdPeers.textContent = String(peersCount);

      // 5. Vel. Bajada
      const tdDown = document.createElement("td");
      tdDown.className = "p-2.5 text-slate-300";
      tdDown.textContent = this._formatearVelocidadDesdeTorrent(t, "down");

      // 6. Vel. Subida
      const tdUp = document.createElement("td");
      tdUp.className = "p-2.5 text-emerald-400";
      tdUp.textContent = this._formatearVelocidadDesdeTorrent(t, "up");

      // 7. Ganancias (XNO) unificadas + popover de detalle a 10-11 decimales
      const tdEconomia = this._crearCeldaEconomiaUnificada({
        infoHash,
        isLicensed,
        boothSharePct,
        tarifaPieza,
        gastoBobinaXNO,
        gananciaPiezaCabina,
        gananciaGeneradaXNO,
        saldoGlobal
      });

      // 8. Botón de menú contextual
      const tdAcciones = document.createElement("td");
      tdAcciones.className = "p-2.5 text-right";

      const actionBtn = document.createElement("button");
      actionBtn.type = "button";
      actionBtn.setAttribute("data-context-trigger", infoHash);
      actionBtn.title = "Opciones de bobina";
      actionBtn.setAttribute("aria-label", `Opciones para ${t.name || infoHash}`);
      actionBtn.className =
        "bg-slate-800 hover:bg-slate-700 text-slate-200 px-2 py-1 rounded border border-slate-700/80 font-bold";
      actionBtn.textContent = "⋮";
      tdAcciones.appendChild(actionBtn);

      tr.appendChild(tdEstado);
      tr.appendChild(tdNombre);
      tr.appendChild(tdProgreso);
      tr.appendChild(tdPeers);
      tr.appendChild(tdDown);
      tr.appendChild(tdUp);
      tr.appendChild(tdEconomia);
      tr.appendChild(tdAcciones);

      fragment.appendChild(tr);
    });

    tbody.appendChild(fragment);
  }
}

if (!customElements.get("nanflix-torrents-table")) {
  customElements.define("nanflix-torrents-table", NanflixTorrentsTable);
}

// Helper global compatible con app.js y sidebar-filters.js
window.renderizarTablaTorrents = function () {
  const tableEl = document.querySelector("nanflix-torrents-table");
  if (tableEl && typeof tableEl.renderizar === "function") {
    tableEl.renderizar();
  }
};
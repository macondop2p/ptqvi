/* ========================================================================
   PTQVI NODE — TABLA PRINCIPAL DE BOBINAS P2P Y CONTABILIDAD NANO (XNO)
   ubicacion: C:\xampp\htdocs\ptqvi\ui\components\torrents-table.js
   ======================================================================== */

class NanflixTorrentsTable extends HTMLElement {
  constructor() {
    super();
    this._initialized = false;
    this._onTorrentsUpdated = () => this.renderizar();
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
                <th scope="col" class="p-2.5">Gasto/Pieza</th>
                <th scope="col" class="p-2.5">Ganancia/Pieza</th>
                <th scope="col" class="p-2.5">Ganancias Est.</th>
                <th scope="col" class="p-2.5">Saldo Wallet</th>
              </tr>
            </thead>
            <tbody id="torrents-table-body" class="font-mono"></tbody>
          </table>
        </div>`;

      this._bindEvents();
      this._initialized = true;
    }

    document.addEventListener("ptqvi:torrents-updated", this._onTorrentsUpdated);
    this.renderizar();
  }

  disconnectedCallback() {
    document.removeEventListener("ptqvi:torrents-updated", this._onTorrentsUpdated);
  }

  _bindEvents() {
    const tbody = this.querySelector("#torrents-table-body");
    if (!tbody) return;

    // Delegación de clic: copiar magnet o seleccionar bobina
    tbody.addEventListener("click", async (e) => {
      const copyBtn = e.target.closest("[data-copy-magnet]");
      if (copyBtn) {
        e.stopPropagation();
        const magnet = copyBtn.getAttribute("data-copy-magnet") || "";
        if (magnet && navigator.clipboard?.writeText) {
          try {
            await navigator.clipboard.writeText(magnet);
            window.registrarHandshakeLog?.("📋 Magnet Link copiado al portapapeles.", "exito");
          } catch (_) {}
        }
        return;
      }

      const row = e.target.closest("tr[data-infohash]");
      if (!row) return;
      const infoHash = row.getAttribute("data-infohash");
      this._seleccionarFila(infoHash);
    });

    // Soporte de teclado (Enter / Espacio) sobre fila enfocada
    tbody.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const row = e.target.closest("tr[data-infohash]");
      if (!row) return;
      e.preventDefault();
      this._seleccionarFila(row.getAttribute("data-infohash"));
    });

    // Menú contextual derecho si existe opciones-der.js
    tbody.addEventListener("contextmenu", (e) => {
      const row = e.target.closest("tr[data-infohash]");
      if (!row) return;
      const infoHash = row.getAttribute("data-infohash");
      this._seleccionarFila(infoHash);

      if (typeof window.abrirMenuContextualTorrent === "function") {
        e.preventDefault();
        window.abrirMenuContextualTorrent(e, infoHash);
      }
    });
  }

  _seleccionarFila(infoHash) {
    if (!infoHash) return;
    if (window.appState) {
      window.appState.selectedInfoHash = infoHash;
    }

    if (typeof window.seleccionarTorrent === "function") {
      window.seleccionarTorrent(infoHash);
    }

    this.renderizar();
  }

  _formatearVelocidad(bytesPerSec) {
    const val = Number(bytesPerSec) || 0;
    if (val >= 1048576) return `${(val / 1048576).toFixed(2)} MB/s`;
    if (val >= 1024) return `${(val / 1024).toFixed(1)} KB/s`;
    return `${Math.round(val)} B/s`;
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
    const selectedHash = window.appState?.selectedInfoHash || "";
    const tarifaPieza = Number(window.appState?.precioPorPiezaXNO) || 0.00001;
    const saldoGlobal = Number(window.appState?.saldoWallet) || 0;

    const filtrados = allTorrents.filter((t) => {
      const progress = Number(t.progress) || 0;
      const uploaded = Number(t.uploadedBytes || t.uploaded || 0);
      const role = String(t.role || "").toUpperCase();

      if (activeFilter === "descargando") return progress < 1;
      if (activeFilter === "sembrando") return progress >= 1 || uploaded > 0;
      if (activeFilter === "manifiestos") return role === "CATALOG_MANIFEST";
      return true;
    });

    tbody.textContent = "";

    if (filtrados.length === 0) {
      const emptyTr = document.createElement("tr");
      const emptyTd = document.createElement("td");
      emptyTd.colSpan = 10;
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
      const infoHash = String(t.infoHash || "");
      const isSelected = Boolean(selectedHash && selectedHash === infoHash);
      const progress = Math.min(1, Math.max(0, Number(t.progress) || 0));
      const pct = (progress * 100).toFixed(1);
      const isSeeding = progress >= 1;
      const isManifest = String(t.role || "").toUpperCase() === "CATALOG_MANIFEST";

      const uploadedBytes = Number(t.uploadedBytes || t.uploaded || 0);
      const uploadedPieces16KB = uploadedBytes / 16384;
      const gananciaEstXNO =
        typeof t.estimatedEarningsXNO === "number"
          ? t.estimatedEarningsXNO
          : uploadedPieces16KB * tarifaPieza;

      const tr = document.createElement("tr");
      tr.setAttribute("data-infohash", infoHash);
      tr.setAttribute("tabindex", "0");
      tr.setAttribute("aria-selected", String(isSelected));
      tr.className = isSelected
        ? "bg-cyan-950/80 border-b border-slate-700/80 cursor-pointer transition-colors"
        : "hover:bg-slate-800 border-b border-slate-800 cursor-pointer transition-colors";

      // 1. Estado
      const tdEstado = document.createElement("td");
      tdEstado.className = isSeeding
        ? "p-2.5 text-emerald-400 font-bold"
        : "p-2.5 text-cyan-400 font-bold";
      tdEstado.textContent = isSeeding ? "⬆️ Sembrando" : "⬇️ Bajando";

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
        copyBtn.className = "bg-slate-800 hover:bg-slate-700 text-cyan-400 px-1.5 py-0.5 rounded border border-slate-700/80";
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
      tdProgreso.textContent = `${pct}%`;

      // 4. Peers
      const tdPeers = document.createElement("td");
      tdPeers.className = "p-2.5 text-cyan-400 font-bold";
      const peersCount = Array.isArray(t.peers) ? t.peers.length : Number(t.numPeers) || 0;
      tdPeers.textContent = String(peersCount);

      // 5. Vel. Bajada
      const tdDown = document.createElement("td");
      tdDown.className = "p-2.5 text-slate-300";
      tdDown.textContent = this._formatearVelocidad(t.downloadSpeed);

      // 6. Vel. Subida
      const tdUp = document.createElement("td");
      tdUp.className = "p-2.5 text-emerald-400";
      tdUp.textContent = this._formatearVelocidad(t.uploadSpeed);

      // 7. Gasto / Pieza (16 KB)
      const tdGastoPieza = document.createElement("td");
      tdGastoPieza.className = "p-2.5 text-rose-400";
      tdGastoPieza.textContent = `${tarifaPieza.toFixed(5)} XNO`;

      // 8. Ganancia / Pieza (16 KB)
      const tdGananciaPieza = document.createElement("td");
      tdGananciaPieza.className = "p-2.5 text-amber-400";
      tdGananciaPieza.textContent = `${tarifaPieza.toFixed(5)} XNO`;

      // 9. Ganancias Estimadas
      const tdGananciaEst = document.createElement("td");
      tdGananciaEst.className = "p-2.5 text-emerald-400 font-bold";
      tdGananciaEst.textContent = `+${gananciaEstXNO.toFixed(6)} XNO`;

      // 10. Saldo Wallet del Nodo
      const tdSaldo = document.createElement("td");
      tdSaldo.className = "p-2.5 text-cyan-400";
      tdSaldo.textContent = `${saldoGlobal.toFixed(4)} XNO`;

      tr.appendChild(tdEstado);
      tr.appendChild(tdNombre);
      tr.appendChild(tdProgreso);
      tr.appendChild(tdPeers);
      tr.appendChild(tdDown);
      tr.appendChild(tdUp);
      tr.appendChild(tdGastoPieza);
      tr.appendChild(tdGananciaPieza);
      tr.appendChild(tdGananciaEst);
      tr.appendChild(tdSaldo);

      fragment.appendChild(tr);
    });

    tbody.appendChild(fragment);
  }
}

customElements.define("nanflix-torrents-table", NanflixTorrentsTable);

// Helper global compatible con app.js y sidebar-filters.js
window.renderizarTablaTorrents = function () {
  const tableEl = document.querySelector("nanflix-torrents-table");
  if (tableEl && typeof tableEl.renderizar === "function") {
    tableEl.renderizar();
  }
};
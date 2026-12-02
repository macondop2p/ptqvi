/* ========================================================================
   PTQVI NODE — BARRA LATERAL DE FILTROS NODALES, WALLET Y GOBERNANZA PGP
   ubicacion: ui/components/sidebar-filters.js
   ======================================================================== */

const ACTIVE_FILTER_CLASSES = [
  "bg-cyan-950/80",
  "border-slate-700/80",
  "text-cyan-400",
  "font-semibold"
];

const INACTIVE_FILTER_CLASSES = [
  "border-transparent",
  "text-slate-400",
  "hover:bg-slate-800"
];

class NanflixSidebar extends HTMLElement {
  constructor() {
    super();
    this._initialized = false;
    this._activeFilter = "todos";
    this._onTorrentsUpdated = () => this.actualizarContadores();
  }

  connectedCallback() {
    if (!this._initialized) {
      this.innerHTML = `
        <aside class="w-full sm:w-48 bg-slate-900 border-b sm:border-b-0 sm:border-r border-slate-800 p-2 flex flex-col justify-between text-xs sm:h-full shrink-0" aria-label="Filtros y controles del nodo">
          <div class="space-y-4">
            <!-- Bloque 1: Estatus de Bobinas en el Nodo -->
            <div>
              <div class="font-bold uppercase tracking-wider text-slate-400 px-2 mb-1.5">
                Estatus Nodales
              </div>
              <ul class="space-y-1">
                <li>
                  <button
                    type="button"
                    id="filter-btn-todos"
                    data-filter="todos"
                    aria-pressed="true"
                    class="w-full flex justify-between items-center px-2 py-1.5 rounded bg-cyan-950/80 border border-slate-700/80 text-cyan-400 font-semibold transition-colors">
                    <span>📥 Todos</span>
                    <span id="filter-count-todos" class="font-mono text-slate-300">0</span>
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    id="filter-btn-descargando"
                    data-filter="descargando"
                    aria-pressed="false"
                    class="w-full flex justify-between items-center px-2 py-1.5 rounded border border-transparent text-slate-400 hover:bg-slate-800 transition-colors">
                    <span>⬇️ Descargando</span>
                    <span id="filter-count-descargando" class="font-mono text-slate-400">0</span>
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    id="filter-btn-sembrando"
                    data-filter="sembrando"
                    aria-pressed="false"
                    class="w-full flex justify-between items-center px-2 py-1.5 rounded border border-transparent text-slate-400 hover:bg-slate-800 transition-colors">
                    <span>⬆️ Sembrando</span>
                    <span id="filter-count-sembrando" class="font-mono text-slate-400">0</span>
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    id="filter-btn-manifiestos"
                    data-filter="manifiestos"
                    aria-pressed="false"
                    class="w-full flex justify-between items-center px-2 py-1.5 rounded border border-transparent text-slate-400 hover:bg-slate-800 transition-colors">
                    <span>📜 Carteleras PGP</span>
                    <span id="filter-count-manifiestos" class="font-mono text-slate-400">0</span>
                  </button>
                </li>
              </ul>
            </div>

            <!-- Bloque 2: Pagos XNO y Confianza PGP -->
            <div>
              <div class="font-bold uppercase tracking-wider text-slate-400 px-2 mb-1.5">
                Pagos &amp; Confianza
              </div>
              <ul class="space-y-1">
                <li>
                  <button
                    type="button"
                    data-open-modal="modal-wallet"
                    aria-haspopup="dialog"
                    aria-controls="modal-wallet"
                    class="w-full flex justify-between items-center px-2 py-1.5 rounded text-slate-300 hover:bg-slate-800 transition-colors">
                    <span>🔑 Configurar Wallet</span>
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    data-open-modal="modal-pgp"
                    aria-haspopup="dialog"
                    aria-controls="modal-pgp"
                    class="w-full flex justify-between items-center px-2 py-1.5 rounded text-purple-300 hover:bg-slate-800 transition-colors">
                    <span>🛡️ Mingueros &amp; Mita</span>
                  </button>
                </li>
              </ul>
            </div>
          </div>

          <!-- Resumen inferior de reparto económico -->
          <div class="border-t border-slate-800 pt-2 mt-3 sm:mt-0 px-2 text-slate-400 space-y-1">
            <div class="font-bold uppercase text-slate-300">Reparto Wire 16KB</div>
            <div>🎬 Autor: <span class="text-cyan-400 font-mono">60%</span></div>
            <div>📡 Cabina: <span class="text-amber-400 font-mono">30% / 90%</span></div>
            <div>🏛️ Teatro: <span class="text-emerald-400 font-mono">10%</span></div>
          </div>
        </aside>`;

      this._bindEvents();
      this._initialized = true;
    }

    document.addEventListener("ptqvi:torrents-updated", this._onTorrentsUpdated);
    this._syncFilterButtonsUI(window.appState?.currentFilter || this._activeFilter);
    this.actualizarContadores();
  }

  disconnectedCallback() {
    document.removeEventListener("ptqvi:torrents-updated", this._onTorrentsUpdated);
  }

  _bindEvents() {
    this.querySelectorAll("[data-filter]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        const filter = e.currentTarget.getAttribute("data-filter") || "todos";
        this.seleccionarFiltro(filter);
      });
    });

    this.querySelectorAll("[data-open-modal]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        const modalId = e.currentTarget.getAttribute("data-open-modal");
        if (!modalId) return;

        if (typeof window.abrirModal === "function") {
          window.abrirModal(modalId);
        } else {
          const el = document.getElementById(modalId);
          if (el) {
            el.classList.remove("hidden");
            el.classList.add("flex");
          }
        }
      });
    });
  }

  _syncFilterButtonsUI(filter) {
    this._activeFilter = filter;
    this.querySelectorAll("[data-filter]").forEach((btn) => {
      const isMatch = btn.getAttribute("data-filter") === filter;
      btn.setAttribute("aria-pressed", String(isMatch));

      if (isMatch) {
        btn.classList.remove(...INACTIVE_FILTER_CLASSES);
        btn.classList.add(...ACTIVE_FILTER_CLASSES);
      } else {
        btn.classList.remove(...ACTIVE_FILTER_CLASSES);
        btn.classList.add(...INACTIVE_FILTER_CLASSES);
      }
    });
  }

  seleccionarFiltro(filter) {
    this._syncFilterButtonsUI(filter);

    if (window.appState) {
      window.appState.currentFilter = filter;
    }

    if (typeof window.filtrarTorrents === "function") {
      window.filtrarTorrents(filter);
    } else if (typeof window.renderizarTablaTorrents === "function") {
      window.renderizarTablaTorrents();
    }
  }

  actualizarContadores() {
    const torrents = Array.isArray(window.appState?.torrents)
      ? window.appState.torrents
      : [];

    const total = torrents.length;
    const descargando = torrents.filter((t) => Number(t.progress) < 1).length;
    const sembrando = torrents.filter((t) => Number(t.progress) >= 1).length;
    const manifiestos = torrents.filter(
      (t) => String(t.role || "").toUpperCase() === "CATALOG_MANIFEST"
    ).length;

    const setCount = (id, val) => {
      const el = this.querySelector(id);
      if (el) el.textContent = String(val);
    };

    setCount("#filter-count-todos", total);
    setCount("#filter-count-descargando", descargando);
    setCount("#filter-count-sembrando", sembrando);
    setCount("#filter-count-manifiestos", manifiestos);
  }
}

customElements.define("nanflix-sidebar", NanflixSidebar);
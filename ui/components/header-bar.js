/* ========================================================================
   PTQVI NODE — BARRA SUPERIOR: LA TULPA (3 PIEDRAS + 2 LLAMAS) Y WALLET XNO
   ubicacion: C:\xampp\htdocs\ptqvi\ui\components\header-bar.js
   ======================================================================== */

class NanflixHeader extends HTMLElement {
  constructor() {
    super();
    this._initialized = false;
  }

  connectedCallback() {
    if (this._initialized) return;

    this.innerHTML = `
      <header class="bg-slate-900 border-b border-slate-800 px-4 py-2 flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
        <!-- Izquierda: Identidad PTQVI y Acciones de Bobina -->
        <div class="flex items-center gap-2">
          <span class="text-lg" aria-hidden="true">🔥</span>
          <h1 class="text-sm font-bold text-cyan-400 tracking-wider">
            PTQVI // LA TULPA
          </h1>

          <button
            type="button"
            data-open-modal="modal-magnet"
            class="bg-cyan-950/80 hover:bg-slate-800 border border-slate-700/80 text-cyan-400 font-semibold px-3 py-1.5 rounded flex items-center gap-1.5 transition-colors">
            <span aria-hidden="true">➕</span>
            <span>Añadir Magnet</span>
          </button>

          <button
            type="button"
            data-open-modal="modal-crear"
            class="bg-amber-950/80 hover:bg-slate-800 border border-slate-700/80 text-amber-400 font-semibold px-3 py-1.5 rounded flex items-center gap-1.5 transition-colors">
            <span aria-hidden="true">🚀</span>
            <span>Sembrar Archivo</span>
          </button>
        </div>

        <!-- Centro: Monitor de Estado de La Tulpa (3 Piedras + 2 Llamas) -->
        <div class="flex items-center gap-2" role="status" aria-label="Estado de servicios de La Tulpa">
          <span id="tulpa-stone-wt" class="tulpa-stone" title="Piedra 1: Motor WebTorrent en Disco">
            🪨 P2P
          </span>
          <span id="tulpa-stone-nano" class="tulpa-stone" title="Piedra 2: Nodo RPC Nano (XNO)">
            🪨 XNO
          </span>
          <span id="tulpa-stone-pgp" class="tulpa-stone" title="Piedra 3: Web of Trust PGP (Mingueros / Mita)">
            🪨 PGP
          </span>
          <span id="tulpa-flame-blue" class="font-mono text-slate-400" title="Llama Azul: Tracker & Enrutamiento">
            🔥 RUTA
          </span>
          <span id="tulpa-flame-yellow" class="font-mono text-slate-400" title="Llama Amarilla: Aliados y Mingueros conectados">
            🔥 RED
          </span>
        </div>

        <!-- Derecha: Billetera Nano (XNO) del Nodo -->
        <button
          type="button"
          id="btn-header-wallet"
          data-open-modal="modal-wallet"
          aria-label="Abrir configuración de billetera Nano del nodo"
          class="bg-slate-950 border border-slate-800 hover:bg-slate-800 px-3 py-1.5 rounded-lg flex items-center gap-2 transition-colors">
          <span id="wallet-badge" class="w-2.5 h-2.5 rounded-full bg-amber-400" aria-hidden="true"></span>
          <span class="text-xs font-mono text-cyan-400" id="toolbar-wallet-address">nano_sin_configurar</span>
          <span id="toolbar-wallet-balance" class="text-xs font-mono text-emerald-400 font-bold">0.0000 XNO</span>
        </button>
      </header>`;

    this._bindEvents();
    this._initialized = true;
  }

  _bindEvents() {
    this.querySelectorAll("[data-open-modal]").forEach((trigger) => {
      trigger.addEventListener("click", (e) => {
        const modalId = e.currentTarget.getAttribute("data-open-modal");
        if (!modalId) return;

        if (typeof window.abrirModal === "function") {
          window.abrirModal(modalId);
        } else {
          const modalEl = document.getElementById(modalId);
          if (modalEl) modalEl.classList.remove("hidden");
        }
      });
    });
  }

  /**
   * Hidrata visualmente las 3 Piedras, 2 Llamas, estado de API y wallet del nodo
   * Invocado periódicamente desde ui/app.js -> actualizarIndicadoresTulpaDOM()
   */
  actualizarEstadoTulpa(state = {}) {
    const tulpa = state.tulpa || {};
    const apiOk = Boolean(state.apiConnected);

    const toggleStone = (id, active) => {
      const el = this.querySelector(id);
      if (!el) return;
      el.classList.toggle("active", Boolean(active));
    };

    toggleStone("#tulpa-stone-wt", tulpa.stoneWebTorrent);
    toggleStone("#tulpa-stone-nano", tulpa.stoneNanoRpc);
    toggleStone("#tulpa-stone-pgp", tulpa.stonePgp);

    const flameBlue = this.querySelector("#tulpa-flame-blue");
    if (flameBlue) {
      flameBlue.className = tulpa.flameBlueRouting
        ? "font-mono tulpa-flame-blue font-bold"
        : "font-mono text-slate-400";
    }

    const flameYellow = this.querySelector("#tulpa-flame-yellow");
    if (flameYellow) {
      flameYellow.className = tulpa.flameYellowAllies
        ? "font-mono tulpa-flame-yellow font-bold"
        : "font-mono text-slate-400";
    }

    const badge = this.querySelector("#wallet-badge");
    if (badge) {
      badge.className = apiOk
        ? "w-2.5 h-2.5 rounded-full bg-emerald-400"
        : "w-2.5 h-2.5 rounded-full bg-rose-400";
    }

    const walletEl = this.querySelector("#toolbar-wallet-address");
    const w = String(state.myWallet || "");
    if (walletEl) {
      walletEl.textContent = w.length >= 64
        ? `${w.slice(0, 10)}...${w.slice(-6)}`
        : (w || "nano_sin_configurar");
    }

    const balanceEl = this.querySelector("#toolbar-wallet-balance");
    if (balanceEl && typeof state.saldoWallet === "number") {
      balanceEl.textContent = `${state.saldoWallet.toFixed(4)} XNO`;
    }
  }
}

customElements.define("nanflix-header", NanflixHeader);
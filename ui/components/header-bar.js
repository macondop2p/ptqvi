/* ========================================================================
   PTQVI NODE — BARRA SUPERIOR: LA TULPA (3 PIEDRAS + 2 LLAMAS) Y WALLET XNO
   ubicacion: ui/components/header-bar.js
   ======================================================================== */

const CHKS_PER_XNO = 10_000_000_000;

class NanflixHeader extends HTMLElement {
  constructor() {
    super();
    this._initialized = false;
    this._dom = {};
    this._onStateSync = () => {
      if (window.appState) {
        this.actualizarEstadoTulpa(window.appState);
      }
    };
  }

  connectedCallback() {
    if (!this._initialized) {
      this.innerHTML = `
        <header class="bg-slate-900 border-b border-slate-800 px-4 py-2 flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
          <!-- Izquierda: Identidad PTQVI y Acciones de Bobina -->
          <div class="flex items-center gap-2">
            <span class="text-lg" aria-hidden="true">🔥</span>
            <h1 id="header-node-title" class="text-sm font-bold text-cyan-400 tracking-wider">
              PTQVI // LA TULPA
            </h1>

            <button
              type="button"
              data-open-modal="modal-magnet"
              aria-haspopup="dialog"
              aria-controls="modal-magnet"
              class="bg-cyan-950/80 hover:bg-slate-800 border border-slate-700/80 text-cyan-400 font-semibold px-3 py-1.5 rounded flex items-center gap-1.5 transition-colors">
              <span aria-hidden="true">➕</span>
              <span>Añadir Magnet</span>
            </button>

            <button
              type="button"
              data-open-modal="modal-crear"
              aria-haspopup="dialog"
              aria-controls="modal-crear"
              class="bg-amber-950/80 hover:bg-slate-800 border border-slate-700/80 text-amber-400 font-semibold px-3 py-1.5 rounded flex items-center gap-1.5 transition-colors">
              <span aria-hidden="true">🚀</span>
              <span>Sembrar Archivo</span>
            </button>
          </div>

          <!-- Centro: Monitor de Estado de La Tulpa (3 Piedras + 2 Llamas) -->
          <div class="flex items-center gap-2" role="status" aria-live="polite" aria-label="Estado de servicios de La Tulpa">
            <span id="tulpa-stone-wt" class="tulpa-stone" title="Piedra 1: Motor WebTorrent en Disco" aria-label="Piedra P2P: inactiva">
              🪨 P2P
            </span>
            <span id="tulpa-stone-nano" class="tulpa-stone" title="Piedra 2: Nodo RPC Nano (XNO)" aria-label="Piedra XNO: inactiva">
              🪨 XNO
            </span>
            <span id="tulpa-stone-pgp" class="tulpa-stone" title="Piedra 3: Web of Trust PGP (Mingueros / Mita)" aria-label="Piedra PGP: inactiva">
              🪨 PGP
            </span>
            <span id="tulpa-flame-blue" class="font-mono text-slate-400" title="Llama Azul: Tracker & Enrutamiento" aria-label="Llama Azul Ruta: apagada">
              🔥 RUTA
            </span>
            <span id="tulpa-flame-yellow" class="font-mono text-slate-400" title="Llama Amarilla: Aliados y Mingueros conectados" aria-label="Llama Amarilla Red: sin aliados">
              🔥 RED
            </span>
          </div>

          <!-- Derecha: Billetera Nano (XNO) del Nodo -->
          <button
            type="button"
            id="btn-header-wallet"
            data-open-modal="modal-wallet"
            aria-haspopup="dialog"
            aria-controls="modal-wallet"
            aria-label="Abrir configuración de billetera Nano del nodo"
            class="bg-slate-950 border border-slate-800 hover:bg-slate-800 px-3 py-1.5 rounded-lg flex items-center gap-2 transition-colors">
            <span id="wallet-badge" class="w-2.5 h-2.5 rounded-full bg-amber-400" aria-hidden="true"></span>
            <span class="text-xs font-mono text-cyan-400" id="toolbar-wallet-address">nano_sin_configurar</span>
            <span class="text-xs font-mono text-emerald-400 font-bold tabular-nums" id="toolbar-wallet-balance">0.0000000000 XNO</span>
          </button>
        </header>`;

      this._cacheDOMReferences();
      this._bindEvents();
      this._initialized = true;
    }

    document.addEventListener("ptqvi:state-updated", this._onStateSync);
    document.addEventListener("ptqvi:torrents-updated", this._onStateSync);

    if (window.appState) {
      this.actualizarEstadoTulpa(window.appState);
    }
  }

  disconnectedCallback() {
    document.removeEventListener("ptqvi:state-updated", this._onStateSync);
    document.removeEventListener("ptqvi:torrents-updated", this._onStateSync);
  }

  _cacheDOMReferences() {
    this._dom = {
      nodeTitle: this.querySelector("#header-node-title"),
      stoneWt: this.querySelector("#tulpa-stone-wt"),
      stoneNano: this.querySelector("#tulpa-stone-nano"),
      stonePgp: this.querySelector("#tulpa-stone-pgp"),
      flameBlue: this.querySelector("#tulpa-flame-blue"),
      flameYellow: this.querySelector("#tulpa-flame-yellow"),
      walletBtn: this.querySelector("#btn-header-wallet"),
      walletBadge: this.querySelector("#wallet-badge"),
      walletAddress: this.querySelector("#toolbar-wallet-address"),
      walletBalance: this.querySelector("#toolbar-wallet-balance")
    };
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

  _formatXnoFromState(state) {
    // Priorizar RAW exacto (BigInt) si está disponible para evitar truncamientos previos a 6 decimales
    const rawStr = String(state.saldoWalletRaw || state.balanceRaw || "").trim();
    if (/^\d+$/.test(rawStr) && rawStr !== "0") {
      const padded = BigInt(rawStr).toString().padStart(31, "0");
      const intPart = padded.slice(0, -30);
      const frac10 = padded.slice(-30, -20);
      return `${intPart}.${frac10}`;
    }

    const num = Number(state.saldoWallet);
    if (!Number.isFinite(num)) return "0.0000000000";
    return num.toFixed(10);
  }

  /**
   * Hidrata visualmente las 3 Piedras, 2 Llamas, estado de API y wallet del nodo.
   * Invocado desde ui/app.js -> actualizarIndicadoresTulpaDOM() y eventos ptqvi:state-updated.
   */
  actualizarEstadoTulpa(state = {}) {
    if (!this._initialized) return;

    const tulpa = state.tulpa || {};
    const apiOk = Boolean(state.apiConnected);

    if (this._dom.nodeTitle && state.nodeName) {
      this._dom.nodeTitle.textContent = `${String(state.nodeName)} // LA TULPA`;
    }

    const updateStone = (el, label, active) => {
      if (!el) return;
      const isOn = Boolean(active);
      el.classList.toggle("active", isOn);
      el.setAttribute("aria-label", `${label}: ${isOn ? "activa" : "inactiva"}`);
    };

    updateStone(this._dom.stoneWt, "Piedra P2P", tulpa.stoneWebTorrent);
    updateStone(this._dom.stoneNano, "Piedra XNO", tulpa.stoneNanoRpc);
    updateStone(this._dom.stonePgp, "Piedra PGP", tulpa.stonePgp);

    if (this._dom.flameBlue) {
      const blueOn = Boolean(tulpa.flameBlueRouting);
      this._dom.flameBlue.className = blueOn
        ? "font-mono tulpa-flame-blue font-bold"
        : "font-mono text-slate-400";
      this._dom.flameBlue.setAttribute("aria-label", `Llama Azul Ruta: ${blueOn ? "encendida" : "apagada"}`);
    }

    if (this._dom.flameYellow) {
      const yellowOn = Boolean(tulpa.flameYellowAllies);
      this._dom.flameYellow.className = yellowOn
        ? "font-mono tulpa-flame-yellow font-bold"
        : "font-mono text-slate-400";
      this._dom.flameYellow.setAttribute("aria-label", `Llama Amarilla Red: ${yellowOn ? "aliados conectados" : "sin aliados"}`);
    }

    const w = String(state.myWallet || "").trim().toLowerCase().replace(/^xrb_/, "nano_");
    const hasWallet = w.length >= 64;

    if (this._dom.walletBadge) {
      if (!apiOk) {
        this._dom.walletBadge.className = "w-2.5 h-2.5 rounded-full bg-rose-400";
      } else if (!hasWallet) {
        this._dom.walletBadge.className = "w-2.5 h-2.5 rounded-full bg-amber-400";
      } else {
        this._dom.walletBadge.className = "w-2.5 h-2.5 rounded-full bg-emerald-400";
      }
    }

    if (this._dom.walletAddress) {
      this._dom.walletAddress.textContent = hasWallet
        ? `${w.slice(0, 10)}...${w.slice(-6)}`
        : (w || "nano_sin_configurar");
    }

    const formattedXno = this._formatXnoFromState(state);
    const totalChk = Math.round(Number(formattedXno) * CHKS_PER_XNO);

    if (this._dom.walletBtn) {
      this._dom.walletBtn.title = w
        ? `Billetera: ${w} | Saldo: ${formattedXno} XNO (${totalChk.toLocaleString("es-ES")} CHK)`
        : "Configurar billetera Nano (XNO) del nodo";
    }

    if (this._dom.walletBalance && (state.saldoWallet !== undefined || state.saldoWalletRaw !== undefined)) {
      this._dom.walletBalance.textContent = `${formattedXno} XNO`;
    }
  }
}

if (!customElements.get("nanflix-header")) {
  customElements.define("nanflix-header", NanflixHeader);
}
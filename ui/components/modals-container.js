/* ========================================================================
   PTQVI NODE — COMPONENTE WEB DE MODALES (BILLETERA, RPC, MAGNETS & PGP)
   ubicacion: ui/components/modals-container.js
   ======================================================================== */

const NANO_ADDRESS_REGEX = /^(nano|xrb)_[13][13456789abcdefghijkmnopqrstuwxyz]{59}$/i;
const NANO_SEED_HEX_REGEX = /^[0-9a-f]{64}$/i;
const PGP_FINGERPRINT_REGEX = /^[a-f0-9]{40}$/i;

const RPC_PRESETS = new Set([
  "https://rpc.nano.to",
  "https://rainstorm.city/api",
  "https://nano.app/api/rpc",
  "https://nodes.nanolify.com/0",
  "http://127.0.0.1:7076"
]);

class NanflixModals extends HTMLElement {
  constructor() {
    super();
    this._initialized = false;
    this._submitting = false;
    this._lastFocusedEl = null;
    this._onDocumentKeydown = null;
  }

  connectedCallback() {
    if (this._initialized) return;

    this.innerHTML = `
      <!-- 1. MODAL BILLETERA Y NODO NANO -->
      <div
        id="modal-wallet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="modal-wallet-title"
        aria-hidden="true"
        class="fixed inset-0 bg-slate-950/90 hidden items-center justify-center p-4 z-50">
        <div class="bg-slate-900 border border-slate-700/80 rounded-lg p-4 w-full max-w-md text-xs shadow-2xl max-h-[90vh] overflow-y-auto">
          <h2 id="modal-wallet-title" class="text-sm font-bold text-cyan-400 border-b border-slate-800 pb-2 mb-3 flex items-center justify-between">
            <span>🔑 Billetera y Nodo Nano (XNO)</span>
            <span id="wallet-rpc-badge" class="text-slate-400 font-normal">RPC: verificando...</span>
          </h2>

          <div class="mb-3">
            <label for="custody-address" class="block text-slate-400 mb-1">Dirección Pública Activa del Nodo (nano_...):</label>
            <div class="flex gap-2">
              <input
                type="text"
                id="custody-address"
                readonly
                placeholder="nano_sin_configurar"
                class="w-full bg-slate-950 border border-slate-800 rounded p-2 text-emerald-400 font-mono"
              />
              <button
                type="button"
                id="btn-copiar-wallet"
                class="bg-slate-800 hover:bg-cyan-950/80 text-cyan-400 border border-slate-700/80 px-3 py-1 rounded shrink-0">
                📋 Copiar
              </button>
            </div>
          </div>

          <div class="mb-3 bg-slate-950 border border-slate-800 rounded p-2.5 flex items-center justify-between">
            <div>
              <span class="block text-slate-400">Saldo Confirmado en Nodo:</span>
              <span id="wallet-modal-balance" class="text-sm font-bold text-emerald-400 font-mono">0.00000000000 XNO</span>
            </div>
            <span id="wallet-custody-mode" class="text-[11px] text-slate-400 font-mono">Custodia AES-256-GCM</span>
          </div>

          <!-- Bloque 1: Token HTTP de Administración PTQVI -->
          <div class="border-t border-slate-800 pt-2.5 mb-3">
            <label for="nano-api-key" class="block text-slate-400 mb-1">Token de Administración HTTP (X-PTQVI-Token):</label>
            <div class="flex gap-2">
              <input
                type="password"
                id="nano-api-key"
                autocomplete="off"
                spellcheck="false"
                placeholder="Token requerido para operaciones de escritura..."
                class="w-full bg-slate-950 border border-slate-800 rounded p-2 text-amber-300 font-mono"
              />
              <button
                type="button"
                data-toggle-input="nano-api-key"
                aria-label="Mostrar u ocultar token"
                class="bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700/80 px-2.5 py-1 rounded shrink-0">
                👁️
              </button>
            </div>
          </div>

          <!-- Bloque 2: Nodo RPC Gratuito + PoW Local en CPU -->
          <div class="border-t border-slate-800 pt-2.5 mb-3 space-y-2">
            <div class="flex items-center justify-between">
              <label for="nano-rpc-preset" class="text-slate-300 font-semibold">
                🌐 Nodo RPC Nano (Plan Gratuito)
              </label>
              <span class="text-[10px] px-1.5 py-0.5 rounded bg-emerald-950 text-emerald-400 border border-emerald-800/60 font-mono">
                ⚡ PoW Local CPU
              </span>
            </div>

            <select
              id="nano-rpc-preset"
              class="w-full bg-slate-950 border border-slate-800 rounded p-2 text-slate-200 font-mono">
              <option value="https://rpc.nano.to">https://rpc.nano.to (Free Tier + API Key)</option>
              <option value="https://rainstorm.city/api">https://rainstorm.city/api (Público Gratuito)</option>
              <option value="https://nano.app/api/rpc">https://nano.app/api/rpc (Público Gratuito)</option>
              <option value="https://nodes.nanolify.com/0">https://nodes.nanolify.com/0 (Público Gratuito)</option>
              <option value="http://127.0.0.1:7076">http://127.0.0.1:7076 (Nodo Nano Local)</option>
              <option value="custom">URL Personalizada...</option>
            </select>

            <input
              type="url"
              id="nano-rpc-url"
              value="https://rpc.nano.to"
              placeholder="https://rpc.nano.to"
              class="w-full bg-slate-950 border border-slate-800 rounded p-2 text-cyan-300 font-mono"
            />

            <div>
              <label for="nano-rpc-free-apikey" class="block text-slate-400 mb-1">
                API Key Gratuita RPC (opcional — recomendada para rpc.nano.to):
              </label>
              <div class="flex gap-2">
                <input
                  type="password"
                  id="nano-rpc-free-apikey"
                  autocomplete="off"
                  spellcheck="false"
                  placeholder="Dejar vacío para conservar clave actual o usar sin key..."
                  class="w-full bg-slate-950 border border-slate-800 rounded p-2 text-amber-300 font-mono"
                />
                <button
                  type="button"
                  data-toggle-input="nano-rpc-free-apikey"
                  aria-label="Mostrar u ocultar API Key RPC"
                  class="bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700/80 px-2.5 py-1 rounded shrink-0">
                  👁️
                </button>
              </div>
            </div>

            <label class="flex items-center gap-2 text-slate-400 cursor-pointer select-none pt-0.5">
              <input type="checkbox" id="nano-local-pow-only" checked class="accent-cyan-500" />
              <span>Generar Proof-of-Work en CPU local (evita HTTP 402 y timeouts RPC)</span>
            </label>
          </div>

          <!-- Bloque 3: Bóveda Criptográfica Nano (Semilla + Contraseña Keystore) -->
          <div class="border-t border-slate-800 pt-2.5 mb-3 space-y-2">
            <div class="text-slate-300 font-semibold">🔐 Bóveda Firmante en Disco (Keystore AES-256-GCM)</div>

            <div>
              <label for="custody-seed" class="block text-slate-400 mb-1">
                Semilla o Clave Privada Nano (64 hex — opcional si ya existe keystore):
              </label>
              <div class="flex gap-2">
                <input
                  type="password"
                  id="custody-seed"
                  maxlength="64"
                  autocomplete="new-password"
                  spellcheck="false"
                  placeholder="Dejar vacío para solo desbloquear el keystore actual..."
                  class="w-full bg-slate-950 border border-slate-800 rounded p-2 text-cyan-300 font-mono uppercase"
                />
                <button
                  type="button"
                  data-toggle-input="custody-seed"
                  aria-label="Mostrar u ocultar semilla"
                  class="bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700/80 px-2.5 py-1 rounded shrink-0">
                  👁️
                </button>
              </div>
            </div>

            <div>
              <label for="custody-passphrase" class="block text-slate-400 mb-1">
                Contraseña del Keystore (mínimo 8 caracteres):
              </label>
              <div class="flex gap-2">
                <input
                  type="password"
                  id="custody-passphrase"
                  autocomplete="new-password"
                  spellcheck="false"
                  placeholder="Clave para cifrar o desbloquear nano-keystore.json..."
                  class="w-full bg-slate-950 border border-slate-800 rounded p-2 text-emerald-300 font-mono"
                />
                <button
                  type="button"
                  data-toggle-input="custody-passphrase"
                  aria-label="Mostrar u ocultar contraseña"
                  class="bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700/80 px-2.5 py-1 rounded shrink-0">
                  👁️
                </button>
              </div>
            </div>
          </div>

          <div class="flex gap-2 mb-2">
            <button
              type="button"
              id="btn-pocket-nano"
              class="bg-slate-800 hover:bg-emerald-950/80 hover:text-emerald-400 border border-slate-700/80 text-slate-200 px-3 py-2 rounded w-full transition-colors">
              💰 Embolsar (Pocket)
            </button>
            <button
              type="button"
              id="btn-settle-nano"
              class="bg-slate-800 hover:bg-amber-950/80 hover:text-amber-300 border border-slate-700/80 text-slate-200 px-3 py-2 rounded w-full transition-colors">
              ⚡ Liquidar Lote XNO
            </button>
          </div>

          <div class="flex gap-2">
            <button
              type="button"
              id="btn-guardar-wallet"
              class="bg-cyan-950/80 hover:bg-slate-800 border border-slate-700/80 text-cyan-400 font-bold px-3 py-2 rounded w-full transition-colors">
              💾 Guardar Configuración
            </button>
            <button
              type="button"
              id="btn-cerrar-wallet"
              class="bg-slate-800 hover:bg-slate-700 text-slate-400 px-3 py-2 rounded w-full transition-colors">
              Cerrar
            </button>
          </div>
        </div>
      </div>

      <!-- 2. MODAL AÑADIR MAGNET LINK -->
      <div
        id="modal-magnet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="modal-magnet-title"
        aria-hidden="true"
        class="fixed inset-0 bg-slate-950/90 hidden items-center justify-center p-4 z-50">
        <div class="bg-slate-900 border border-slate-700/80 rounded-lg p-4 w-full max-w-md text-xs shadow-2xl">
          <h2 id="modal-magnet-title" class="text-sm font-bold text-cyan-400 border-b border-slate-800 pb-2 mb-3">
            🧲 Añadir Magnet Link al Nodo Persistente
          </h2>

          <div class="mb-3">
            <label for="input-magnet-link" class="block text-slate-400 mb-1">Enlace Magnet / URI:</label>
            <input
              type="text"
              id="input-magnet-link"
              placeholder="magnet:?xt=urn:btih:..."
              class="w-full bg-slate-950 border border-slate-800 rounded p-2 text-slate-200 font-mono"
            />
          </div>

          <div class="mb-3">
            <label for="input-magnet-role" class="block text-slate-400 mb-1">Rol de la Bobina en La Tulpa:</label>
            <select
              id="input-magnet-role"
              class="w-full bg-slate-950 border border-slate-800 rounded p-2 text-slate-200 font-mono">
              <option value="REEL">🎬 REEL — Película / Contenido Audiovisual</option>
              <option value="CATALOG_MANIFEST">📜 CATALOG_MANIFEST — Cartelera Firmada PGP</option>
            </select>
          </div>

          <div class="flex gap-2">
            <button
              type="button"
              id="btn-procesar-magnet"
              class="bg-cyan-950/80 hover:bg-slate-800 border border-slate-700/80 text-cyan-400 font-bold px-3 py-2 rounded w-full transition-colors">
              📥 Descargar &amp; Re-sembrar en Disco
            </button>
            <button
              type="button"
              id="btn-cerrar-magnet"
              class="bg-slate-800 hover:bg-slate-700 text-slate-400 px-3 py-2 rounded w-full transition-colors">
              Cancelar
            </button>
          </div>
        </div>
      </div>

      <!-- 3. MODAL CREAR Y SEMBRAR TORRENT -->
      <div
        id="modal-crear"
        role="dialog"
        aria-modal="true"
        aria-labelledby="modal-crear-title"
        aria-hidden="true"
        class="fixed inset-0 bg-slate-950/90 hidden items-center justify-center p-4 z-50">
        <div class="bg-slate-900 border border-slate-700/80 rounded-lg p-4 w-full max-w-md text-xs shadow-2xl">
          <h2 id="modal-crear-title" class="text-sm font-bold text-amber-400 border-b border-slate-800 pb-2 mb-3">
            🚀 Sembrar Archivo en Almacenamiento PTQVI
          </h2>

          <div class="mb-3">
            <label for="input-file-seed" class="block text-slate-400 mb-1">Seleccionar Archivo (.mp4, .webm, .pgp, .json):</label>
            <input
              type="file"
              id="input-file-seed"
              class="w-full bg-slate-950 border border-slate-800 rounded p-2 text-slate-300"
            />
          </div>

          <div class="mb-3">
            <label for="input-seed-title" class="block text-slate-400 mb-1">Título Visible del Rollo (opcional):</label>
            <input
              type="text"
              id="input-seed-title"
              placeholder="Ej. La Última Bobina de Medianoche"
              class="w-full bg-slate-950 border border-slate-800 rounded p-2 text-slate-200"
            />
          </div>

          <div class="mb-3">
            <label for="input-seed-creator-wallet" class="block text-slate-400 mb-1">
              Wallet del Creador (50% XNO — dejar vacío si es obra libre 90% Cabina):
            </label>
            <input
              type="text"
              id="input-seed-creator-wallet"
              placeholder="nano_1..."
              class="w-full bg-slate-950 border border-slate-800 rounded p-2 text-emerald-400 font-mono"
            />
          </div>

          <div class="mb-3">
            <label for="generated-magnet" class="block text-slate-400 mb-1">Magnet Link Generado:</label>
            <div class="flex gap-2">
              <input
                type="text"
                id="generated-magnet"
                readonly
                placeholder="Aparecerá aquí al publicar..."
                class="w-full bg-slate-950 border border-slate-800 rounded p-2 text-amber-300 font-mono"
              />
              <button
                type="button"
                id="btn-copiar-magnet-generado"
                class="bg-slate-800 hover:bg-cyan-950/80 text-cyan-400 border border-slate-700/80 px-3 py-1 rounded shrink-0">
                📋 Copiar
              </button>
            </div>
          </div>

          <div class="flex gap-2">
            <button
              type="button"
              id="btn-ejecutar-crear"
              class="bg-amber-950/80 hover:bg-slate-800 border border-slate-700/80 text-amber-400 font-bold px-3 py-2 rounded w-full transition-colors">
              🚀 Subir &amp; Sembrar
            </button>
            <button
              type="button"
              id="btn-cerrar-crear"
              class="bg-slate-800 hover:bg-slate-700 text-slate-400 px-3 py-2 rounded w-full transition-colors">
              Cerrar
            </button>
          </div>
        </div>
      </div>

      <!-- 4. MODAL GOBERNANZA PGP (MINGUEROS & LA MITA) -->
      <div
        id="modal-pgp"
        role="dialog"
        aria-modal="true"
        aria-labelledby="modal-pgp-title"
        aria-hidden="true"
        class="fixed inset-0 bg-slate-950/90 hidden items-center justify-center p-4 z-50">
        <div class="bg-slate-900 border border-slate-700/80 rounded-lg p-4 w-full max-w-md text-xs shadow-2xl space-y-3">
          <h2 id="modal-pgp-title" class="text-sm font-bold text-purple-300 border-b border-slate-800 pb-2">
            🛡️ Gobernanza PGP // Mingueros &amp; La Mita
          </h2>

          <!-- Bloque A: Registrar clave pública PGP -->
          <div class="space-y-2 border-b border-slate-800 pb-3">
            <label for="input-pgp-armored" class="block text-slate-400">
              Registrar Clave Pública PGP (.asc / ASCII Armor):
            </label>
            <textarea
              id="input-pgp-armored"
              rows="3"
              placeholder="-----BEGIN PGP PUBLIC KEY BLOCK-----..."
              class="w-full bg-slate-950 border border-slate-800 rounded p-2 text-slate-200 font-mono"></textarea>
            <div class="flex gap-2">
              <input
                type="text"
                id="input-pgp-alias"
                placeholder="Alias opcional (ej. Cabildo_Sur)"
                class="w-full bg-slate-950 border border-slate-800 rounded p-2 text-slate-200"
              />
              <button
                type="button"
                id="btn-registrar-pgp"
                class="bg-purple-950/80 hover:bg-slate-800 border border-slate-700/80 text-purple-300 font-bold px-3 py-2 rounded shrink-0 transition-colors">
                ➕ Registrar Clave
              </button>
            </div>
          </div>

          <!-- Bloque B: Asignar condena de La Mita -->
          <div class="space-y-2">
            <div>
              <label for="input-pgp-fingerprint" class="block text-slate-400 mb-1">Huella PGP a Sancionar (40 hex):</label>
              <input
                type="text"
                id="input-pgp-fingerprint"
                maxlength="40"
                placeholder="43EDF890EE3FA07AA14A42033B17E4464CABCFB8"
                class="w-full bg-slate-950 border border-slate-800 rounded p-2 text-cyan-400 font-mono uppercase"
              />
            </div>

            <div>
              <label for="input-mita-chunks" class="block text-slate-400 mb-1">Cuota La Mita (bloques de 16 KB — 65536 = 1 GB):</label>
              <input
                type="number"
                id="input-mita-chunks"
                value="65536"
                min="1"
                step="1"
                class="w-full bg-slate-950 border border-slate-800 rounded p-2 text-amber-300 font-mono"
              />
            </div>

            <div class="flex gap-2 pt-1">
              <button
                type="button"
                id="btn-asignar-mita"
                class="bg-rose-950/80 hover:bg-slate-800 border border-slate-700/80 text-rose-400 font-bold px-3 py-2 rounded w-full transition-colors">
                ⚖️ Asignar Condena Mita
              </button>
              <button
                type="button"
                id="btn-cerrar-pgp"
                class="bg-slate-800 hover:bg-slate-700 text-slate-400 px-3 py-2 rounded w-full transition-colors">
                Cerrar
              </button>
            </div>
          </div>
        </div>
      </div>
    `;

    this._bindModalHelpers();
    this._bindEvents();
    this._initialized = true;
  }

  disconnectedCallback() {
    if (this._onDocumentKeydown) {
      document.removeEventListener("keydown", this._onDocumentKeydown);
      this._onDocumentKeydown = null;
    }
  }

  _resetCreateModalFields() {
    const fileInput = this.querySelector("#input-file-seed");
    const titleInput = this.querySelector("#input-seed-title");
    const creatorInput = this.querySelector("#input-seed-creator-wallet");
    const magnetOut = this.querySelector("#generated-magnet");

    if (fileInput) fileInput.value = "";
    if (titleInput) titleInput.value = "";
    if (creatorInput) creatorInput.value = "";
    if (magnetOut) magnetOut.value = "";
  }

  _clearSensitiveWalletInputs() {
    const seedInput = this.querySelector("#custody-seed");
    const passInput = this.querySelector("#custody-passphrase");
    const rpcKeyInput = this.querySelector("#nano-rpc-free-apikey");
    if (seedInput) {
      seedInput.value = "";
      seedInput.type = "password";
    }
    if (passInput) {
      passInput.value = "";
      passInput.type = "password";
    }
    if (rpcKeyInput) {
      rpcKeyInput.value = "";
      rpcKeyInput.type = "password";
    }
  }

  _syncWalletModalFields() {
    const addrInput = this.querySelector("#custody-address");
    const tokenInput = this.querySelector("#nano-api-key");
    const balanceEl = this.querySelector("#wallet-modal-balance");
    const rpcBadge = this.querySelector("#wallet-rpc-badge");
    const modeBadge = this.querySelector("#wallet-custody-mode");
    const rpcPreset = this.querySelector("#nano-rpc-preset");
    const rpcUrlInput = this.querySelector("#nano-rpc-url");
    const rpcKeyInput = this.querySelector("#nano-rpc-free-apikey");
    const localPowCheck = this.querySelector("#nano-local-pow-only");

    if (addrInput) {
      addrInput.value = window.appState?.myWallet || "nano_sin_configurar";
    }
    if (tokenInput) {
      tokenInput.value =
        window.appState?.adminToken || localStorage.getItem("ptqvi_admin_token") || "";
    }
    if (balanceEl) {
      const bal = Number(window.appState?.saldoWallet || 0);
      balanceEl.textContent = `${bal.toFixed(11)} XNO`;
    }

    const rpcCfg = window.appState?.tulpa?.rpcConfig || {};
    const activeRpcUrl =
      rpcCfg.primaryRpc || localStorage.getItem("ptqvi_nano_rpc_url") || "https://rpc.nano.to";

    if (rpcUrlInput) {
      rpcUrlInput.value = activeRpcUrl;
    }
    if (rpcPreset) {
      rpcPreset.value = RPC_PRESETS.has(activeRpcUrl) ? activeRpcUrl : "custom";
    }
    if (rpcKeyInput && rpcCfg.hasApiKey) {
      rpcKeyInput.placeholder = "•••••••• (API Key configurada — escribir para reemplazar)";
    }
    if (localPowCheck) {
      const savedLocalPow = localStorage.getItem("ptqvi_nano_local_pow");
      localPowCheck.checked =
        typeof rpcCfg.localPowOnly === "boolean"
          ? rpcCfg.localPowOnly
          : savedLocalPow !== "false";
    }

    if (rpcBadge) {
      const rpcOk = Boolean(window.appState?.tulpa?.stoneNanoRpc);
      rpcBadge.textContent = rpcOk ? "● RPC Nano Conectado" : "○ RPC Nano Offline";
      rpcBadge.className = rpcOk
        ? "text-emerald-400 font-normal"
        : "text-amber-400 font-normal";
    }
    if (modeBadge && typeof window.appState?.tulpa?.hasNodeSeed === "boolean") {
      const canSign = window.appState.tulpa.hasNodeSeed;
      modeBadge.textContent = canSign ? "● Modo Firmante Activo" : "○ Modo Watch-Only";
      modeBadge.className = canSign
        ? "text-[11px] text-emerald-400 font-mono"
        : "text-[11px] text-amber-400 font-mono";
    }
  }

  _bindModalHelpers() {
    window.abrirModal = (modalId) => {
      const el = document.getElementById(modalId);
      if (!el) return;

      this._lastFocusedEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      el.classList.remove("hidden");
      el.classList.add("flex");
      el.setAttribute("aria-hidden", "false");

      if (modalId === "modal-wallet") {
        this._clearSensitiveWalletInputs();
        this._syncWalletModalFields();
      } else if (modalId === "modal-crear") {
        this._resetCreateModalFields();
      }

      const firstFocusable = el.querySelector("input:not([readonly]), select, textarea, button");
      firstFocusable?.focus();
    };

    window.cerrarModal = (modalId) => {
      const el = document.getElementById(modalId);
      if (!el) return;

      if (modalId === "modal-wallet") {
        this._clearSensitiveWalletInputs();
      }

      el.classList.add("hidden");
      el.classList.remove("flex");
      el.setAttribute("aria-hidden", "true");

      if (this._lastFocusedEl && typeof this._lastFocusedEl.focus === "function") {
        this._lastFocusedEl.focus();
        this._lastFocusedEl = null;
      }
    };

    this.querySelectorAll('[role="dialog"]').forEach((backdrop) => {
      backdrop.addEventListener("click", (e) => {
        if (e.target === backdrop) {
          window.cerrarModal(backdrop.id);
        }
      });
    });

    this.querySelectorAll("[data-toggle-input]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const targetId = btn.getAttribute("data-toggle-input");
        const input = targetId ? this.querySelector(`#${targetId}`) : null;
        if (!input) return;
        input.type = input.type === "password" ? "text" : "password";
      });
    });

    this._onDocumentKeydown = (e) => {
      if (e.key !== "Escape") return;
      this.querySelectorAll('[role="dialog"]:not(.hidden)').forEach((openModal) => {
        window.cerrarModal(openModal.id);
      });
    };
    document.addEventListener("keydown", this._onDocumentKeydown);
  }

  _bindEvents() {
    // Sincronizar preset de nodo RPC gratuito con campo URL
    this.querySelector("#nano-rpc-preset")?.addEventListener("change", (e) => {
      const val = String(e.target.value || "").trim();
      const urlInput = this.querySelector("#nano-rpc-url");
      if (val && val !== "custom" && urlInput) {
        urlInput.value = val;
      } else if (val === "custom") {
        urlInput?.focus();
      }
    });

    // 1. Wallet Nano: Copiar dirección, Pocket, Settle, RPC gratuito y Bóveda Keystore
    this.querySelector("#btn-copiar-wallet")?.addEventListener("click", async () => {
      const addr = this.querySelector("#custody-address")?.value.trim() || "";
      if (!addr || !NANO_ADDRESS_REGEX.test(addr)) return;
      try {
        await navigator.clipboard.writeText(addr);
        window.registrarHandshakeLog?.("📋 Dirección Nano del nodo copiada.", "exito");
      } catch {
        // Fallback silencioso
      }
    });

    this.querySelector("#btn-pocket-nano")?.addEventListener("click", async (e) => {
      if (this._submitting) return;
      const btn = e.currentTarget;
      this._submitting = true;
      btn.disabled = true;
      btn.textContent = "⏳ Embolsando...";

      try {
        const res = await window.ptqviApiRequest("/nano/pocket", { method: "POST" });
        const count = Number(res.pocketedCount) || 0;
        window.registrarHandshakeLog?.(
          count > 0
            ? `💰 Nodo PTQVI embolsó ${count} bloque(s) XNO pendientes (PoW local).`
            : "ℹ️ No hay bloques Nano pendientes por embolsar.",
          count > 0 ? "exito" : "info"
        );
        await window.sincronizarConDemonioPtqvi?.();
        this._syncWalletModalFields();
      } catch (err) {
        window.registrarHandshakeLog?.(`❌ Error en pocket Nano: ${err.message}`, "error");
      } finally {
        this._submitting = false;
        btn.disabled = false;
        btn.textContent = "💰 Embolsar (Pocket)";
      }
    });

    this.querySelector("#btn-settle-nano")?.addEventListener("click", async (e) => {
      if (this._submitting) return;
      const btn = e.currentTarget;
      this._submitting = true;
      btn.disabled = true;
      btn.textContent = "⏳ Liquidando...";

      try {
        const res = await window.ptqviApiRequest("/nano/settle", { method: "POST" });
        const count = Number(res.settledCount) || 0;
        window.registrarHandshakeLog?.(
          count > 0
            ? `⚡ Liquidación on-chain completada: ${count} transacción(es) XNO emitidas.`
            : "ℹ️ Sin bloques de 16 KB pendientes por liquidar.",
          count > 0 ? "exito" : "info"
        );
        await window.sincronizarConDemonioPtqvi?.();
        this._syncWalletModalFields();
      } catch (err) {
        window.registrarHandshakeLog?.(`❌ Error liquidando XNO: ${err.message}`, "error");
      } finally {
        this._submitting = false;
        btn.disabled = false;
        btn.textContent = "⚡ Liquidar Lote XNO";
      }
    });

    this.querySelector("#btn-guardar-wallet")?.addEventListener("click", async (e) => {
      if (this._submitting) return;

      const tokenVal = this.querySelector("#nano-api-key")?.value.trim() || "";
      const rpcUrl = this.querySelector("#nano-rpc-url")?.value.trim() || "https://rpc.nano.to";
      const freeApiKey = this.querySelector("#nano-rpc-free-apikey")?.value.trim() || "";
      const localPowOnly = Boolean(this.querySelector("#nano-local-pow-only")?.checked);
      const seedVal = this.querySelector("#custody-seed")?.value.trim().toUpperCase() || "";
      const passVal = this.querySelector("#custody-passphrase")?.value || "";

      if (rpcUrl && !/^https?:\/\/.+/i.test(rpcUrl)) {
        window.registrarHandshakeLog?.(
          "⚠️ La URL del nodo RPC Nano debe iniciar con http:// o https://.",
          "error"
        );
        return;
      }

      // Validar semilla si se proporcionó; permitir passphrase sola para desbloquear keystore existente
      if (seedVal && !NANO_SEED_HEX_REGEX.test(seedVal)) {
        window.registrarHandshakeLog?.(
          "⚠️ La semilla o clave privada Nano debe tener exactamente 64 caracteres hexadecimales.",
          "error"
        );
        return;
      }
      if ((seedVal || passVal) && passVal.trim().length < 8) {
        window.registrarHandshakeLog?.(
          "⚠️ La contraseña del keystore debe tener al menos 8 caracteres visibles.",
          "error"
        );
        return;
      }

      if (tokenVal) {
        localStorage.setItem("ptqvi_admin_token", tokenVal);
      } else {
        localStorage.removeItem("ptqvi_admin_token");
      }
      localStorage.setItem("ptqvi_nano_rpc_url", rpcUrl);
      localStorage.setItem("ptqvi_nano_local_pow", String(localPowOnly));
      if (window.appState) {
        window.appState.adminToken = tokenVal;
      }

      const btn = e.currentTarget;
      this._submitting = true;
      btn.disabled = true;
      btn.textContent = "⏳ Guardando...";

      try {
        // 1. Aplicar configuración de nodo RPC gratuito + PoW local CPU en memoria
        await window.ptqviApiRequest("/nano/config", {
          method: "POST",
          body: {
            rpcUrl,
            ...(freeApiKey ? { apiKey: freeApiKey } : {}),
            localPowOnly,
            ...(!seedVal && passVal ? { passphrase: passVal } : {})
          }
        });

        // 2. Si se ingresó una semilla nueva, inicializar/re-cifrar keystore en disco
        if (seedVal) {
          const res = await window.ptqviApiRequest("/nano/wallet/init", {
            method: "POST",
            body: { seed: seedVal, passphrase: passVal }
          });
          window.registrarHandshakeLog?.(
            `🔐 Bóveda Nano activada en disco (${res.address || "nano_..."}) | PoW Local: ${localPowOnly ? "ON" : "AUTO"}.`,
            "exito"
          );
        } else if (passVal) {
          window.registrarHandshakeLog?.(
            `🔓 Keystore desbloqueado y RPC configurado (${rpcUrl} | PoW Local CPU).`,
            "exito"
          );
        } else {
          window.registrarHandshakeLog?.(
            `✅ Configuración RPC guardada (${rpcUrl} | PoW Local: ${localPowOnly ? "CPU" : "RPC+CPU"}).`,
            "exito"
          );
        }

        this._clearSensitiveWalletInputs();
        window.cerrarModal("modal-wallet");
        await window.sincronizarConDemonioPtqvi?.();
      } catch (err) {
        window.registrarHandshakeLog?.(`❌ Error guardando configuración: ${err.message}`, "error");
      } finally {
        this._submitting = false;
        btn.disabled = false;
        btn.textContent = "💾 Guardar Configuración";
      }
    });

    this.querySelector("#btn-cerrar-wallet")?.addEventListener("click", () => {
      window.cerrarModal("modal-wallet");
    });

    // 2. Añadir Magnet Link al nodo
    this.querySelector("#btn-procesar-magnet")?.addEventListener("click", async (e) => {
      if (this._submitting) return;
      const magnetURI = this.querySelector("#input-magnet-link")?.value.trim() || "";
      const role = this.querySelector("#input-magnet-role")?.value || "REEL";

      if (!magnetURI.startsWith("magnet:?xt=urn:btih:")) {
        window.registrarHandshakeLog?.("⚠️ Enlace magnet inválido.", "error");
        return;
      }

      const btn = e.currentTarget;
      this._submitting = true;
      btn.disabled = true;
      btn.textContent = "⏳ Conectando al enjambre...";

      try {
        const res = await window.ptqviApiRequest("/torrents/add", {
          method: "POST",
          body: { magnetURI, role }
        });
        window.registrarHandshakeLog?.(
          `🧲 Bobina añadida al nodo: ${res.name} (${res.infoHash.slice(0, 12)}...)`,
          "exito"
        );
        this.querySelector("#input-magnet-link").value = "";
        window.cerrarModal("modal-magnet");
        await window.sincronizarConDemonioPtqvi?.();
      } catch (err) {
        window.registrarHandshakeLog?.(`❌ Error añadiendo magnet: ${err.message}`, "error");
      } finally {
        this._submitting = false;
        btn.disabled = false;
        btn.textContent = "📥 Descargar & Re-sembrar en Disco";
      }
    });

    this.querySelector("#btn-cerrar-magnet")?.addEventListener("click", () => {
      window.cerrarModal("modal-magnet");
    });

    // 3. Subir y sembrar archivo en disco
    this.querySelector("#btn-ejecutar-crear")?.addEventListener("click", async (e) => {
      if (this._submitting) return;
      const fileInput = this.querySelector("#input-file-seed");
      const file = fileInput?.files?.[0];

      if (!file) {
        window.registrarHandshakeLog?.("⚠️ Selecciona un archivo antes de sembrar.", "error");
        return;
      }

      const title = this.querySelector("#input-seed-title")?.value.trim() || file.name;
      const creatorWallet = this.querySelector("#input-seed-creator-wallet")?.value.trim() || "";

      if (creatorWallet && !NANO_ADDRESS_REGEX.test(creatorWallet)) {
        window.registrarHandshakeLog?.(
          "⚠️ Dirección Nano del creador inválida (debe iniciar con nano_1 o nano_3 y tener 65 caracteres).",
          "error"
        );
        return;
      }

      const role = file.name.endsWith(".pgp") || file.name.endsWith(".json") ? "CATALOG_MANIFEST" : "REEL";

      const btn = e.currentTarget;
      this._submitting = true;
      btn.disabled = true;
      btn.textContent = "⏳ Subiendo y calculando piezas...";

      try {
        const formData = new FormData();
        formData.append("file", file);
        formData.append("title", title);
        formData.append("creatorWallet", creatorWallet.toLowerCase().replace(/^xrb_/, "nano_"));
        formData.append("role", role);

        const data = await window.ptqviApiRequest("/upload-seed", {
          method: "POST",
          body: formData
        });

        const magnetOut = this.querySelector("#generated-magnet");
        if (magnetOut) magnetOut.value = data.magnetURI;

        if (navigator.clipboard?.writeText && data.magnetURI) {
          navigator.clipboard.writeText(data.magnetURI).catch(() => {});
        }

        window.registrarHandshakeLog?.(
          `🚀 Sembrando "${data.name}" (${data.infoHash.slice(0, 12)}...) en disco PTQVI.`,
          "exito"
        );
        await window.sincronizarConDemonioPtqvi?.();
      } catch (err) {
        window.registrarHandshakeLog?.(`❌ Error sembrando archivo: ${err.message}`, "error");
      } finally {
        this._submitting = false;
        btn.disabled = false;
        btn.textContent = "🚀 Subir & Sembrar";
      }
    });

    this.querySelector("#btn-copiar-magnet-generado")?.addEventListener("click", async () => {
      const val = this.querySelector("#generated-magnet")?.value.trim();
      if (!val) return;
      try {
        await navigator.clipboard.writeText(val);
        window.registrarHandshakeLog?.("📋 Magnet Link copiado al portapapeles.", "exito");
      } catch {
        // Fallback silencioso
      }
    });

    this.querySelector("#btn-cerrar-crear")?.addEventListener("click", () => {
      window.cerrarModal("modal-crear");
    });

    // 4. Gobernanza PGP (Registro de Clave + Condena La Mita)
    this.querySelector("#btn-registrar-pgp")?.addEventListener("click", async (e) => {
      if (this._submitting) return;
      const publicKeyArmored = this.querySelector("#input-pgp-armored")?.value.trim() || "";
      const alias = this.querySelector("#input-pgp-alias")?.value.trim() || "";

      if (!publicKeyArmored.includes("BEGIN PGP PUBLIC KEY BLOCK")) {
        window.registrarHandshakeLog?.("⚠️ Pega una clave pública PGP válida (ASCII Armor).", "error");
        return;
      }

      const btn = e.currentTarget;
      this._submitting = true;
      btn.disabled = true;
      btn.textContent = "⏳ Registrando...";

      try {
        const res = await window.ptqviApiRequest("/trust/register", {
          method: "POST",
          body: { publicKeyArmored, alias }
        });
        const fp = res.identity?.fingerprint || "";
        window.registrarHandshakeLog?.(
          `🔑 Llave PGP registrada (${res.identity?.alias || fp.slice(-8)}).`,
          "exito"
        );
        this.querySelector("#input-pgp-armored").value = "";
        this.querySelector("#input-pgp-alias").value = "";
        await window.sincronizarConDemonioPtqvi?.();
      } catch (err) {
        window.registrarHandshakeLog?.(`❌ Error registrando clave PGP: ${err.message}`, "error");
      } finally {
        this._submitting = false;
        btn.disabled = false;
        btn.textContent = "➕ Registrar Clave";
      }
    });

    this.querySelector("#btn-asignar-mita")?.addEventListener("click", async (e) => {
      if (this._submitting) return;
      const pgpFingerprint = (this.querySelector("#input-pgp-fingerprint")?.value || "")
        .replace(/\s+/g, "")
        .toUpperCase();
      const requiredChunks16KB = Math.floor(Number(this.querySelector("#input-mita-chunks")?.value) || 0);

      if (!PGP_FINGERPRINT_REGEX.test(pgpFingerprint)) {
        window.registrarHandshakeLog?.("⚠️ Huella PGP inválida: debe tener exactamente 40 caracteres hexadecimales.", "error");
        return;
      }
      if (requiredChunks16KB < 1) {
        window.registrarHandshakeLog?.("⚠️ La cuota de La Mita debe ser al menos 1 bloque de 16 KB.", "error");
        return;
      }

      const btn = e.currentTarget;
      this._submitting = true;
      btn.disabled = true;
      btn.textContent = "⏳ Aplicando...";

      try {
        await window.ptqviApiRequest("/trust/mita", {
          method: "POST",
          body: { pgpFingerprint, requiredChunks16KB, reason: "LA_TULPA_GOVERNANCE" }
        });
        window.registrarHandshakeLog?.(
          `⚖️ Condena de La Mita asignada (${requiredChunks16KB} chunks de 16 KB).`,
          "exito"
        );
        this.querySelector("#input-pgp-fingerprint").value = "";
        window.cerrarModal("modal-pgp");
        await window.sincronizarConDemonioPtqvi?.();
      } catch (err) {
        window.registrarHandshakeLog?.(`❌ Error en gobernanza PGP: ${err.message}`, "error");
      } finally {
        this._submitting = false;
        btn.disabled = false;
        btn.textContent = "⚖️ Asignar Condena Mita";
      }
    });

    this.querySelector("#btn-cerrar-pgp")?.addEventListener("click", () => {
      window.cerrarModal("modal-pgp");
    });
  }
}

customElements.define("nanflix-modals", NanflixModals);
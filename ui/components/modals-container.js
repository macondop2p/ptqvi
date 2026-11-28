/* ========================================================================
   PTQVI NODE — COMPONENTE WEB DE MODALES (BILLETERA, MAGNETS, SEED & PGP)
   ubicacion: C:\xampp\htdocs\ptqvi\ui\components\modals-container.js
   ======================================================================== */

class NanflixModals extends HTMLElement {
  constructor() {
    super();
    this._initialized = false;
    this._submitting = false;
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
        class="fixed inset-0 bg-slate-950 hidden items-center justify-center p-4 z-50">
        <div class="bg-slate-900 border border-slate-700/80 rounded-lg p-4 w-full max-w-md text-xs shadow-2xl">
          <h2 id="modal-wallet-title" class="text-sm font-bold text-cyan-400 border-b border-slate-800 pb-2 mb-3 flex items-center justify-between">
            <span>🔑 Billetera y Nodo Nano (XNO)</span>
            <span class="text-slate-400 font-normal">Keystore Nodo PTQVI</span>
          </h2>

          <div class="mb-3">
            <label for="custody-address" class="block text-slate-400 mb-1">Dirección Pública Activa del Nodo (nano_...):</label>
            <input
              type="text"
              id="custody-address"
              readonly
              placeholder="nano_sin_configurar"
              class="w-full bg-slate-950 border border-slate-800 rounded p-2 text-emerald-400 font-mono"
            />
          </div>

          <div class="mb-3">
            <label for="custody-seed" class="block text-slate-400 mb-1">Seed Privada (64 hex — opcional si ya está en disco):</label>
            <input
              type="password"
              id="custody-seed"
              autocomplete="off"
              placeholder="••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••"
              class="w-full bg-slate-950 border border-slate-800 rounded p-2 text-cyan-400 font-mono"
            />
          </div>

          <div class="border-t border-slate-800 pt-2 mb-3">
            <label for="nano-api-key" class="block text-slate-400 mb-1">Token de Administración PTQVI / API Key RPC:</label>
            <input
              type="password"
              id="nano-api-key"
              autocomplete="off"
              placeholder="Token X-PTQVI-Token o API Key RPC..."
              class="w-full bg-slate-950 border border-slate-800 rounded p-2 text-amber-300 font-mono"
            />
          </div>

          <div class="flex gap-2 mb-2">
            <button
              type="button"
              id="btn-generar-seed"
              class="bg-slate-800 hover:bg-emerald-950/80 hover:text-emerald-400 border border-slate-700/80 text-slate-200 px-3 py-2 rounded w-full transition-colors">
              💰 Embolsar Pendientes (Pocket)
            </button>
            <button
              type="button"
              id="btn-guardar-wallet"
              class="bg-cyan-950/80 hover:bg-slate-800 border border-slate-700/80 text-cyan-400 font-bold px-3 py-2 rounded w-full transition-colors">
              💾 Guardar Token / Wallet
            </button>
          </div>

          <button
            type="button"
            id="btn-cerrar-wallet"
            class="w-full bg-slate-800 hover:bg-slate-700 text-slate-400 py-1.5 rounded transition-colors">
            Cerrar
          </button>
        </div>
      </div>

      <!-- 2. MODAL AÑADIR MAGNET LINK -->
      <div
        id="modal-magnet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="modal-magnet-title"
        aria-hidden="true"
        class="fixed inset-0 bg-slate-950 hidden items-center justify-center p-4 z-50">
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
        class="fixed inset-0 bg-slate-950 hidden items-center justify-center p-4 z-50">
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
              Wallet del Creador (60% XNO — dejar vacío si es obra libre 90% Cabina):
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
        class="fixed inset-0 bg-slate-950 hidden items-center justify-center p-4 z-50">
        <div class="bg-slate-900 border border-slate-700/80 rounded-lg p-4 w-full max-w-md text-xs shadow-2xl">
          <h2 id="modal-pgp-title" class="text-sm font-bold text-purple-300 border-b border-slate-800 pb-2 mb-3">
            🛡️ Gobernanza PGP // Mingueros &amp; La Mita
          </h2>

          <div class="mb-3">
            <label for="input-pgp-fingerprint" class="block text-slate-400 mb-1">Huella PGP (40 hex):</label>
            <input
              type="text"
              id="input-pgp-fingerprint"
              placeholder="43EDF890EE3FA07AA14A42033B17E4464CABCFB8"
              class="w-full bg-slate-950 border border-slate-800 rounded p-2 text-cyan-400 font-mono"
            />
          </div>

          <div class="mb-3">
            <label for="input-mita-chunks" class="block text-slate-400 mb-1">Cuota La Mita (bloques de 16 KB — 65536 = 1 GB):</label>
            <input
              type="number"
              id="input-mita-chunks"
              value="65536"
              min="1"
              class="w-full bg-slate-950 border border-slate-800 rounded p-2 text-amber-300 font-mono"
            />
          </div>

          <div class="flex gap-2 mb-2">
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
    `;

    this._bindModalHelpers();
    this._bindEvents();
    this._initialized = true;
  }

  _bindModalHelpers() {
    window.abrirModal = (modalId) => {
      const el = document.getElementById(modalId);
      if (!el) return;
      el.classList.remove("hidden");
      el.classList.add("flex");
      el.setAttribute("aria-hidden", "false");

      if (modalId === "modal-wallet") {
        const addrInput = document.getElementById("custody-address");
        const tokenInput = document.getElementById("nano-api-key");
        if (addrInput) addrInput.value = window.appState?.myWallet || "nano_sin_configurar";
        if (tokenInput) tokenInput.value = localStorage.getItem("ptqvi_admin_token") || "";
      }
    };

    window.cerrarModal = (modalId) => {
      const el = document.getElementById(modalId);
      if (!el) return;
      el.classList.add("hidden");
      el.classList.remove("flex");
      el.setAttribute("aria-hidden", "true");
    };

    // Cerrar al hacer clic en el fondo oscuro del modal
    this.querySelectorAll('[role="dialog"]').forEach((backdrop) => {
      backdrop.addEventListener("click", (e) => {
        if (e.target === backdrop) {
          window.cerrarModal(backdrop.id);
        }
      });
    });

    // Cerrar con tecla Escape
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      this.querySelectorAll('[role="dialog"]:not(.hidden)').forEach((openModal) => {
        window.cerrarModal(openModal.id);
      });
    });
  }

  _bindEvents() {
    // 1. Wallet & Pocket
    this.querySelector("#btn-generar-seed")?.addEventListener("click", async () => {
      if (typeof window.iniciarServiciosNanoWallet === "function") {
        await window.iniciarServiciosNanoWallet();
      } else if (typeof window.generarNuevaSeed === "function") {
        window.generarNuevaSeed();
      }
    });

    this.querySelector("#btn-guardar-wallet")?.addEventListener("click", async () => {
      const tokenVal = this.querySelector("#nano-api-key")?.value.trim() || "";
      if (tokenVal) {
        localStorage.setItem("ptqvi_admin_token", tokenVal);
      } else {
        localStorage.removeItem("ptqvi_admin_token");
      }

      if (typeof window.guardarConfiguracionWallet === "function") {
        window.guardarConfiguracionWallet();
      } else {
        window.registrarHandshakeLog?.("✅ Token de administración PTQVI actualizado.", "exito");
        window.cerrarModal("modal-wallet");
        await window.sincronizarConDemonioPtqvi?.();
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
        if (typeof window.ptqviApiRequest === "function") {
          const res = await window.ptqviApiRequest("/torrents/add", {
            method: "POST",
            body: { magnetURI, role }
          });
          window.registrarHandshakeLog?.(`🧲 Bobina añadida al nodo: ${res.name} (${res.infoHash.slice(0, 12)}...)`, "exito");
          this.querySelector("#input-magnet-link").value = "";
          window.cerrarModal("modal-magnet");
          await window.sincronizarConDemonioPtqvi?.();
        } else if (typeof window.procesarMagnetInput === "function") {
          window.procesarMagnetInput();
        }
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
      const role = file.name.endsWith(".pgp") || file.name.endsWith(".json") ? "CATALOG_MANIFEST" : "REEL";

      const btn = e.currentTarget;
      this._submitting = true;
      btn.disabled = true;
      btn.textContent = "⏳ Subiendo y calculando piezas...";

      try {
        if (typeof window.ptqviApiRequest === "function") {
          const formData = new FormData();
          formData.append("file", file);
          formData.append("title", title);
          formData.append("creatorWallet", creatorWallet);
          formData.append("role", role);

          const headers = {};
          const adminToken = localStorage.getItem("ptqvi_admin_token") || "";
          if (adminToken) headers["X-PTQVI-Token"] = adminToken;

          const response = await fetch("/api/upload-seed", {
            method: "POST",
            headers,
            body: formData
          });
          const data = await response.json();
          if (!response.ok || data.ok === false) {
            throw new Error(data.error || `HTTP ${response.status}`);
          }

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
        } else if (typeof window.crearYSembrarTorrent === "function") {
          window.crearYSembrarTorrent();
        }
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

    // 4. Gobernanza PGP (La Mita)
    this.querySelector("#btn-asignar-mita")?.addEventListener("click", async () => {
      const pgpFingerprint = this.querySelector("#input-pgp-fingerprint")?.value.trim() || "";
      const requiredChunks16KB = Number(this.querySelector("#input-mita-chunks")?.value) || 65536;

      if (!pgpFingerprint) {
        window.registrarHandshakeLog?.("⚠️ Ingresa la huella PGP de 40 caracteres.", "error");
        return;
      }

      try {
        await window.ptqviApiRequest?.("/trust/mita", {
          method: "POST",
          body: { pgpFingerprint, requiredChunks16KB, reason: "LA_TULPA_GOVERNANCE" }
        });
        window.registrarHandshakeLog?.(
          `⚖️ Condena de La Mita asignada (${requiredChunks16KB} chunks de 16 KB).`,
          "exito"
        );
        window.cerrarModal("modal-pgp");
        await window.sincronizarConDemonioPtqvi?.();
      } catch (err) {
        window.registrarHandshakeLog?.(`❌ Error en gobernanza PGP: ${err.message}`, "error");
      }
    });

    this.querySelector("#btn-cerrar-pgp")?.addEventListener("click", () => {
      window.cerrarModal("modal-pgp");
    });
  }
}

customElements.define("nanflix-modals", NanflixModals);
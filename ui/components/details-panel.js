/* ========================================================================
   PTQVI NODE — COMPONENTE WEB DEL PANEL DE DETALLES (BATCHED & BLINDADO)
   ubicacion: ui/components/details-panel.js
   ======================================================================== */

class NanflixDetailsPanel extends HTMLElement {
  constructor() {
    super();
    this._initialized = false;
    this._batchTimer = null;
    this._liquidando = false;
    this._loadingPeers = false;
    this._maxLogEntries = 100;
    this._selectedTorrent = null;
    this._pendingStats = {
      recibidos: 0,
      gastos: 0,
      enviados: 0,
      ingresos: 0
    };

    this._onTorrentSelected = (e) => {
      const hash = String(e?.detail?.infoHash || window.appState?.selectedInfoHash || "").toLowerCase();
      if (!hash) return;
      const found = Array.isArray(window.appState?.torrents)
        ? window.appState.torrents.find((t) => String(t.infoHash || "").toLowerCase() === hash)
        : null;
      if (found) {
        this.mostrarDetalleTorrent(found);
      }
    };

    this._onTorrentsUpdated = () => {
      const selectedHash = String(
        this._selectedTorrent?.infoHash || window.appState?.selectedInfoHash || ""
      ).toLowerCase();
      if (selectedHash && Array.isArray(window.appState?.torrents)) {
        const updated = window.appState.torrents.find(
          (t) => String(t.infoHash || "").toLowerCase() === selectedHash
        );
        if (updated) {
          this.mostrarDetalleTorrent(updated);
        }
      }
    };
  }

  connectedCallback() {
    if (!this._initialized) {
      this.innerHTML = `
        <div class="flex border-b border-slate-800 bg-slate-950 text-xs" role="tablist" aria-label="Panel de detalles P2P">
          <button
            type="button"
            id="tab-btn-reproductor"
            role="tab"
            aria-selected="true"
            aria-controls="tab-content-reproductor"
            class="tab-btn px-4 py-2 font-semibold border-b-2 border-cyan-500 text-cyan-400"
            data-tab="reproductor">
            🎥 Reproductor &amp; Streaming
          </button>
          <button
            type="button"
            id="tab-btn-liquidaciones"
            role="tab"
            aria-selected="false"
            aria-controls="tab-content-liquidaciones"
            class="tab-btn px-4 py-2 font-semibold text-slate-400 hover:text-slate-200"
            data-tab="liquidaciones">
            💎 Liquidación y Handshake Nano
          </button>
          <button
            type="button"
            id="tab-btn-peers"
            role="tab"
            aria-selected="false"
            aria-controls="tab-content-peers"
            class="tab-btn px-4 py-2 font-semibold text-slate-400 hover:text-slate-200"
            data-tab="peers">
            🔍 Peers, Billeteras &amp; PGP
          </button>
        </div>

        <div class="flex-grow p-3 overflow-y-auto">
          <!-- TAB 1: REPRODUCTOR E INSPECTOR DE BOBINA -->
          <div
            id="tab-content-reproductor"
            role="tabpanel"
            aria-labelledby="tab-btn-reproductor"
            class="tab-content h-full flex flex-col sm:flex-row items-center justify-center gap-3">
            <video id="video-player" controls playsinline class="max-h-full max-w-full rounded bg-black hidden"></video>
            <div id="torrent-inspector-card" class="hidden w-full max-w-2xl bg-slate-950 border border-slate-800 rounded p-3 font-mono text-xs space-y-1.5">
              <div class="flex items-center justify-between gap-2">
                <span id="inspector-title" class="text-slate-100 font-bold truncate">Sin selección</span>
                <span id="inspector-policy" class="px-2 py-0.5 rounded bg-cyan-950 text-cyan-300 border border-cyan-800/60 shrink-0"></span>
              </div>
              <div class="text-slate-400 truncate">
                InfoHash: <span id="inspector-infohash" class="text-slate-300"></span>
              </div>
              <div class="text-slate-400 truncate">
                Autor (XNO): <span id="inspector-creator" class="text-emerald-400"></span>
              </div>
              <div id="inspector-metrics" class="text-slate-300 tabular-nums"></div>
            </div>
            <span id="player-placeholder" class="text-xs text-slate-400 font-mono">
              Selecciona una bobina sembrada en el nodo PTQVI para inspeccionar o reproducir.
            </span>
          </div>

          <!-- TAB 2: LIQUIDACIONES Y HANDSHAKE (CONTABILIDAD SEPARADA) -->
          <div
            id="tab-content-liquidaciones"
            role="tabpanel"
            aria-labelledby="tab-btn-liquidaciones"
            class="tab-content hidden space-y-3 font-mono text-xs">
            <div class="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3">
              <!-- Recibidos (Gastos) -->
              <div class="bg-slate-950 p-2.5 rounded border border-slate-800">
                <span class="text-slate-400 block text-xs uppercase tracking-wider">📥 Chunks Recibidos (16KB)</span>
                <span id="stat-chunks-recibidos" class="text-base font-bold text-amber-400 tabular-nums">0 chunks</span>
              </div>
              <div class="bg-slate-950 p-2.5 rounded border border-slate-800">
                <span class="text-slate-400 block text-xs uppercase tracking-wider">💸 Gastos (A Liquidar)</span>
                <span id="stat-gastos-xno" class="text-base font-bold text-rose-400 tabular-nums">0.0000000000 XNO</span>
              </div>

              <!-- Enviados (Ingresos) -->
              <div class="bg-slate-950 p-2.5 rounded border border-slate-800">
                <span class="text-slate-400 block text-xs uppercase tracking-wider">📤 Chunks Enviados (16KB)</span>
                <span id="stat-chunks-enviados" class="text-base font-bold text-cyan-400 tabular-nums">0 chunks</span>
              </div>
              <div class="bg-slate-950 p-2.5 rounded border border-slate-800">
                <span class="text-slate-400 block text-xs uppercase tracking-wider">💰 Ingresos Cabina (30%/90%)</span>
                <span id="stat-ingresos-xno" class="text-base font-bold text-emerald-400 tabular-nums">0.0000000000 XNO</span>
              </div>
            </div>

            <!-- Botón de Liquidación -->
            <div class="bg-slate-950 p-2.5 rounded border border-slate-800 flex items-center justify-between gap-2">
              <span class="text-xs text-slate-400 hidden sm:inline">
                Ejecutar corte de bloques 60/30/10 en la Block-Lattice Nano (XNO):
              </span>
              <button
                type="button"
                id="btn-ejecutar-liquidacion"
                class="w-full sm:w-auto px-4 bg-emerald-950/80 hover:bg-slate-800 border border-slate-700/80 text-emerald-400 font-bold py-2 rounded text-xs transition-colors">
                ⚡ Ejecutar Liquidación en Red Nano
              </button>
            </div>

            <!-- Log de Handshake -->
            <div class="bg-slate-950 p-2.5 rounded border border-slate-800 text-xs text-slate-400">
              <span class="text-slate-300 font-bold block mb-1">Handshake BEP-10 (nanflix_xno_wire) &amp; Estado RPC:</span>
              <div id="handshake-log" class="text-xs h-16 overflow-y-auto font-mono">
                <div class="text-slate-400">[Sistema PTQVI inicializado. Esperando handshakes con peers...]</div>
              </div>
            </div>
          </div>

          <!-- TAB 3: VISUALIZADOR DE PEERS -->
          <div
            id="tab-content-peers"
            role="tabpanel"
            aria-labelledby="tab-btn-peers"
            class="tab-content hidden space-y-3 font-mono text-xs">
            <div class="flex items-center justify-between bg-slate-950 p-2.5 rounded border border-slate-800">
              <div>
                <span class="text-slate-200 font-bold block">Enjambre BEP-10 &amp; Gobernanza PGP (Mingueros / La Mita)</span>
                <span class="text-slate-400 text-xs">Peers conectados, piezas de 16 KB transferidas y direcciones Nano</span>
              </div>
              <button
                type="button"
                id="btn-recargar-peers"
                class="px-3 py-1 bg-slate-800 hover:bg-cyan-950/80 text-slate-200 hover:text-cyan-400 rounded text-xs border border-slate-700/80 transition-colors">
                🔄 Sincronizar Peers
              </button>
            </div>

            <div class="bg-slate-950 rounded border border-slate-800 overflow-hidden">
              <div class="max-h-48 overflow-y-auto">
                <table class="w-full text-left text-xs">
                  <thead class="bg-slate-900 text-slate-400 border-b border-slate-800 sticky top-0">
                    <tr>
                      <th class="p-2">Peer / Rol PGP</th>
                      <th class="p-2">Piezas (16 KB)</th>
                      <th class="p-2">Dirección Billetera Nano</th>
                    </tr>
                  </thead>
                  <tbody id="peers-table-body">
                    <tr>
                      <td colspan="3" class="p-4 text-center text-slate-400">
                        No hay peers ni billeteras registradas en el enjambre actual.
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>`;

      this._cacheDOMReferences();
      this.bindEvents();
      this._initialized = true;
    }

    document.addEventListener("ptqvi:torrent-selected", this._onTorrentSelected);
    document.addEventListener("ptqvi:torrents-updated", this._onTorrentsUpdated);
    this._volcarEstadisticasDOM();
  }

  disconnectedCallback() {
    document.removeEventListener("ptqvi:torrent-selected", this._onTorrentSelected);
    document.removeEventListener("ptqvi:torrents-updated", this._onTorrentsUpdated);

    if (this._batchTimer) {
      clearTimeout(this._batchTimer);
      this._batchTimer = null;
    }

    const videoEl = this.querySelector("#video-player");
    if (videoEl) {
      videoEl.pause();
      videoEl.removeAttribute("src");
      videoEl.load();
    }
  }

  _cacheDOMReferences() {
    this._elRecibidos = this.querySelector("#stat-chunks-recibidos");
    this._elGastos = this.querySelector("#stat-gastos-xno");
    this._elEnviados = this.querySelector("#stat-chunks-enviados");
    this._elIngresos = this.querySelector("#stat-ingresos-xno");
    this._btnLiquidar = this.querySelector("#btn-ejecutar-liquidacion");
    this._btnRecargarPeers = this.querySelector("#btn-recargar-peers");
    this._handshakeLog = this.querySelector("#handshake-log");
    this._peersTableBody = this.querySelector("#peers-table-body");
    this._playerPlaceholder = this.querySelector("#player-placeholder");
    this._inspectorCard = this.querySelector("#torrent-inspector-card");
    this._inspectorTitle = this.querySelector("#inspector-title");
    this._inspectorPolicy = this.querySelector("#inspector-policy");
    this._inspectorInfoHash = this.querySelector("#inspector-infohash");
    this._inspectorCreator = this.querySelector("#inspector-creator");
    this._inspectorMetrics = this.querySelector("#inspector-metrics");
  }

  bindEvents() {
    const tabButtons = Array.from(this.querySelectorAll(".tab-btn"));

    tabButtons.forEach((btn, idx) => {
      btn.addEventListener("click", (e) => {
        const tabTarget = e.currentTarget.getAttribute("data-tab");
        this.cambiarTab(tabTarget);

        if (window.appState) {
          window.appState.activeDetailTab = tabTarget;
        }

        this.dispatchEvent(
          new CustomEvent("tab-changed", {
            detail: { tab: tabTarget },
            bubbles: true,
            composed: true
          })
        );

        if (tabTarget === "peers") {
          this._refrescarPeersDesdeNodo();
        }
      });

      btn.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
        e.preventDefault();
        const dir = e.key === "ArrowRight" ? 1 : -1;
        const nextBtn = tabButtons[(idx + dir + tabButtons.length) % tabButtons.length];
        nextBtn?.focus();
        nextBtn?.click();
      });
    });

    this._btnLiquidar?.addEventListener("click", async () => {
      if (this._liquidando) return;

      this.dispatchEvent(
        new CustomEvent("ejecutar-liquidacion", {
          bubbles: true,
          composed: true
        })
      );

      this._setEstadoLiquidando(true);
      try {
        if (typeof window.ptqviApiRequest === "function") {
          const res = await window.ptqviApiRequest("/nano/settle", { method: "POST" });
          const count = Number(res.settledCount) || 0;
          this.agregarLogHandshake(
            count > 0
              ? `✅ Liquidación on-chain ejecutada: ${count} bloque(s) enviado(s) en red Nano.`
              : "ℹ️ Sin saldos pendientes por encima del umbral mínimo (0.000001 XNO).",
            count > 0 ? "exito" : "info"
          );
          if (typeof window.sincronizarConDemonioPtqvi === "function") {
            await window.sincronizarConDemonioPtqvi();
          }
        } else if (typeof window.ejecutarLiquidacionOnChain === "function") {
          await window.ejecutarLiquidacionOnChain();
        } else {
          this.agregarLogHandshake(
            "⚠️ Motor de liquidación Nano no disponible en este contexto.",
            "error"
          );
        }
      } catch (err) {
        this.agregarLogHandshake(`❌ Error ejecutando liquidación: ${err?.message || err}`, "error");
      } finally {
        this._setEstadoLiquidando(false);
      }
    });

    this._btnRecargarPeers?.addEventListener("click", () => {
      this.dispatchEvent(
        new CustomEvent("recargar-peers", {
          bubbles: true,
          composed: true
        })
      );
      this._refrescarPeersDesdeNodo();
    });
  }

  _formatXno10(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return "0.0000000000";
    return num.toFixed(10);
  }

  _normalizarPorcentaje(torrent) {
    if (torrent?.done === true) return 100;
    const raw = Number(torrent?.progress);
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    const pct = raw <= 1 ? raw * 100 : raw;
    return Math.min(100, Math.max(0, pct));
  }

  mostrarDetalleTorrent(torrentObj) {
    this._selectedTorrent = torrentObj && torrentObj.infoHash ? torrentObj : null;
    if (!this._inspectorCard || !this._playerPlaceholder) return;

    if (!this._selectedTorrent || !this._selectedTorrent.name) {
      this._inspectorCard.classList.add("hidden");
      this._playerPlaceholder.classList.remove("hidden");
      return;
    }

    const t = this._selectedTorrent;
    const isLicensed = Boolean(t.creatorWallet);
    const pct = this._normalizarPorcentaje(t).toFixed(1);
    const tarifaPieza = Number(window.appState?.precioPorPiezaXNO) || 0.00001;
    const boothShareRatio = isLicensed ? 0.3 : 0.9;

    const upChunks = Number.isFinite(Number(t.uploadedChunks16KB))
      ? Number(t.uploadedChunks16KB)
      : (Number(t.uploadedBytes || t.uploaded || 0)) / 16384;

    const earnedRaw =
      typeof t.earnedXno === "number"
        ? t.earnedXno
        : typeof t.estimatedEarningsXNO === "number"
        ? t.estimatedEarningsXNO
        : upChunks * tarifaPieza * boothShareRatio;

    const peersCount = Array.isArray(t.peers) ? t.peers.length : Number(t.numPeers) || 0;

    this._playerPlaceholder.classList.add("hidden");
    this._inspectorCard.classList.remove("hidden");

    if (this._inspectorTitle) this._inspectorTitle.textContent = String(t.name);
    if (this._inspectorPolicy) {
      this._inspectorPolicy.textContent = isLicensed
        ? "LICENCIADO (60/30/10)"
        : "OBRA LIBRE (90/10)";
    }
    if (this._inspectorInfoHash) this._inspectorInfoHash.textContent = String(t.infoHash);
    if (this._inspectorCreator) {
      this._inspectorCreator.textContent = isLicensed
        ? String(t.creatorWallet)
        : "Sin creador (90% para nodo sembrador)";
    }
    if (this._inspectorMetrics) {
      this._inspectorMetrics.textContent = `Progreso: ${pct}% | Peers: ${peersCount} | Servido: ${Math.round(upChunks)} chunks (+${this._formatXno10(earnedRaw)} XNO)`;
    }
  }

  renderizar(torrentObj) {
    this.mostrarDetalleTorrent(torrentObj);
  }

  async _refrescarPeersDesdeNodo() {
    if (typeof window.renderizarTablaPeers === "function") {
      window.renderizarTablaPeers();
      return;
    }

    if (typeof window.ptqviApiRequest !== "function" || this._loadingPeers) return;

    this._loadingPeers = true;
    if (this._btnRecargarPeers) {
      this._btnRecargarPeers.disabled = true;
      this._btnRecargarPeers.textContent = "⏳ Sincronizando...";
    }

    try {
      const data = await window.ptqviApiRequest("/torrents");
      const torrents = Array.isArray(data.torrents) ? data.torrents : [];
      const aggregated = [];

      for (const t of torrents) {
        if (!Array.isArray(t.peers)) continue;
        for (const p of t.peers) {
          aggregated.push({
            id: p.peerId || "peer",
            torrentName: t.name || t.infoHash || "",
            piezas: Math.round((Number(p.uploadedPieces) || 0) + (Number(p.downloadedPieces) || 0)),
            wallet: p.wallet || "",
            trustState: p.trustState || "TRUST_ALLY",
            pgpFingerprint: p.pgpFingerprint || ""
          });
        }
      }

      this.actualizarPeersTabla(aggregated);
    } catch (err) {
      this.agregarLogHandshake(`⚠️ Error sincronizando peers: ${err.message}`, "error");
    } finally {
      this._loadingPeers = false;
      if (this._btnRecargarPeers) {
        this._btnRecargarPeers.disabled = false;
        this._btnRecargarPeers.textContent = "🔄 Sincronizar Peers";
      }
    }
  }

  _setEstadoLiquidando(activo) {
    this._liquidando = Boolean(activo);
    if (!this._btnLiquidar) return;

    this._btnLiquidar.disabled = this._liquidando;
    this._btnLiquidar.textContent = this._liquidando
      ? "⏳ Procesando Bloques en Red Nano..."
      : "⚡ Ejecutar Liquidación en Red Nano";
  }

  cambiarTab(tabName) {
    if (!tabName) return;

    this.querySelectorAll(".tab-content").forEach((el) => el.classList.add("hidden"));
    this.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.classList.remove("border-b-2", "border-cyan-500", "text-cyan-400");
      btn.classList.add("text-slate-400");
      btn.setAttribute("aria-selected", "false");
    });

    const targetContent = this.querySelector(`#tab-content-${tabName}`);
    const targetBtn = this.querySelector(`#tab-btn-${tabName}`);

    if (targetContent) targetContent.classList.remove("hidden");
    if (targetBtn) {
      targetBtn.classList.add("border-b-2", "border-cyan-500", "text-cyan-400");
      targetBtn.classList.remove("text-slate-400");
      targetBtn.setAttribute("aria-selected", "true");
    }
  }

  _volcarEstadisticasDOM() {
    const { recibidos, gastos, enviados, ingresos } = this._pendingStats;
    if (this._elRecibidos) this._elRecibidos.textContent = `${Math.round(recibidos)} chunks`;
    if (this._elGastos) this._elGastos.textContent = `${this._formatXno10(gastos)} XNO`;
    if (this._elEnviados) this._elEnviados.textContent = `${Math.round(enviados)} chunks`;
    if (this._elIngresos) this._elIngresos.textContent = `${this._formatXno10(ingresos)} XNO`;
  }

  actualizarLiquidaciones(chunksRecibidos = 0, gastosXNO = 0, chunksEnviados = 0, ingresosXNO = 0) {
    if (typeof chunksRecibidos === "object" && chunksRecibidos !== null) {
      const data = chunksRecibidos;
      this._pendingStats.recibidos = Number(data.chunksRecibidos ?? data.recibidos ?? data.piezasTotal) || 0;
      this._pendingStats.gastos = Number(data.gastosXNO ?? data.gastos ?? data.montoXNO) || 0;
      this._pendingStats.enviados = Number(data.chunksEnviados ?? data.enviados) || 0;
      this._pendingStats.ingresos = Number(data.ingresosXNO ?? data.ingresos) || 0;
    } else {
      this._pendingStats.recibidos = Number(chunksRecibidos) || 0;
      this._pendingStats.gastos = Number(gastosXNO) || 0;
      this._pendingStats.enviados = Number(chunksEnviados) || 0;
      this._pendingStats.ingresos = Number(ingresosXNO) || 0;
    }

    if (this._batchTimer) return;

    this._batchTimer = setTimeout(() => {
      this._volcarEstadisticasDOM();
      this._batchTimer = null;
    }, 250);
  }

  agregarLogHandshake(mensaje, tipo = "info") {
    const container = this._handshakeLog || this.querySelector("#handshake-log");
    if (!container) return;

    const logEntry = document.createElement("div");
    logEntry.className =
      tipo === "exito"
        ? "text-emerald-400"
        : tipo === "error"
        ? "text-rose-400"
        : "text-slate-400";

    logEntry.textContent = `[${new Date().toLocaleTimeString()}] ${String(mensaje)}`;
    container.appendChild(logEntry);

    while (container.children.length > this._maxLogEntries) {
      container.removeChild(container.firstElementChild);
    }

    container.scrollTop = container.scrollHeight;
  }

  actualizarPeersTabla(peersArray = []) {
    const tbody = this._peersTableBody || this.querySelector("#peers-table-body");
    if (!tbody) return;

    tbody.innerHTML = "";
    const lista = Array.isArray(peersArray) ? peersArray : [];

    if (lista.length === 0) {
      const emptyRow = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 3;
      td.className = "p-4 text-center text-slate-400";
      td.textContent = "No hay peers ni billeteras registradas en el enjambre actual.";
      emptyRow.appendChild(td);
      tbody.appendChild(emptyRow);
      return;
    }

    const fragment = document.createDocumentFragment();

    lista.forEach((peer) => {
      const tr = document.createElement("tr");

      const tdId = document.createElement("td");
      tdId.className = "p-2 font-mono text-slate-300";
      const rawId = String(peer.id || "Desconocido");
      const shortId = rawId.length > 12 ? `${rawId.substring(0, 12)}...` : rawId;
      const roleTag =
        peer.trustState === "TRUST_MINGUERO"
          ? " [MINGUERO]"
          : peer.trustState === "TRUST_MITA"
          ? " [LA MITA]"
          : "";
      const swarmTag = peer.torrentName ? ` · ${String(peer.torrentName).slice(0, 18)}` : "";
      tdId.title = [peer.pgpFingerprint ? `PGP: ${peer.pgpFingerprint}` : "", peer.torrentName || ""]
        .filter(Boolean)
        .join(" | ");
      tdId.textContent = `${shortId}${roleTag}${swarmTag}`;

      const tdPiezas = document.createElement("td");
      tdPiezas.className = "p-2 font-mono text-amber-400 font-bold tabular-nums";
      tdPiezas.textContent = `${Number(peer.piezas) || 0} pzs`;

      const tdWallet = document.createElement("td");
      const isSanctioned = peer.trustState === "TRUST_MITA";
      tdWallet.className = isSanctioned
        ? "p-2 font-mono text-rose-400"
        : "p-2 font-mono text-emerald-400";
      tdWallet.textContent = isSanctioned
        ? `${peer.wallet || "Sin wallet"} (BLOQUEADO POR MITA)`
        : peer.wallet || "No vinculada";

      tr.appendChild(tdId);
      tr.appendChild(tdPiezas);
      tr.appendChild(tdWallet);

      fragment.appendChild(tr);
    });

    tbody.appendChild(fragment);
  }
}

if (!customElements.get("nanflix-details-panel")) {
  customElements.define("nanflix-details-panel", NanflixDetailsPanel);
}
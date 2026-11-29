/* ========================================================================
   PTQVI NODE — SINCRONIZADOR Y VISUALIZADOR DE PEERS, WALLETS XNO & PGP
   ubicacion: C:\xampp\htdocs\ptqvi\ui\components\peerwallets.js
   ======================================================================== */

/**
 * Extrae el total de bloques de 16 KB transferidos con un peer desde cualquier formato de telemetría.
 */
function calcularPiezas16KBPeer(peerObj) {
  if (!peerObj || typeof peerObj !== "object") return 0;

  const upChunks =
    Number(peerObj.uploadedChunks16KB) ||
    Number(peerObj.uploadedPieces) ||
    0;
  const downChunks =
    Number(peerObj.downloadedChunks16KB) ||
    Number(peerObj.downloadedPieces) ||
    0;
  const legacyPiezas = Number(peerObj.piezas) || 0;

  if (upChunks > 0 || downChunks > 0 || legacyPiezas > 0) {
    return Math.round(upChunks + downChunks + legacyPiezas);
  }

  const uploadedBytes = Number(peerObj.uploadedBytes) || 0;
  const downloadedBytes = Number(peerObj.downloadedBytes) || 0;
  return Math.round((uploadedBytes + downloadedBytes) / 16384);
}

/**
 * Recopila y unifica todos los peers activos desde:
 * 1. window.appState.torrents (telemetría en vivo del demonio PTQVI /api/torrents)
 * 2. window.torrentPeerWallets (mapa legacy agrupado por infoHash)
 * 3. window.peerWallets (mapa plano legacy)
 *
 * Si existe una bobina seleccionada (selectedInfoHash), filtra sus peers; si no, lista todo el enjambre.
 */
function recopilarPeersActivosUnificados(filterInfoHash = "") {
  const unificados = new Map();
  const targetHash = String(
    filterInfoHash || window.appState?.selectedInfoHash || ""
  )
    .trim()
    .toLowerCase();

  // 1. Fuente primaria: Enjambres activos del demonio PTQVI
  const torrents = Array.isArray(window.appState?.torrents)
    ? window.appState.torrents
    : [];

  for (const t of torrents) {
    const tHash = String(t.infoHash || "").trim().toLowerCase();
    if (targetHash && tHash !== targetHash) continue;
    if (!Array.isArray(t.peers)) continue;

    for (const p of t.peers) {
      const peerId = String(p.peerId || "peer-desconocido");
      const key = `${peerId}_${tHash}`;

      unificados.set(key, {
        id: peerId,
        infoHash: tHash,
        torrentName: t.name || tHash.slice(0, 12),
        piezas: calcularPiezas16KBPeer(p),
        unsettledChunks16KB: Math.round(Number(p.unsettledChunks16KB) || 0),
        wallet: String(p.wallet || "").trim(),
        trustState: p.trustState || "TRUST_ALLY",
        pgpFingerprint: String(p.pgpFingerprint || "").trim()
      });
    }
  }

  // 2. Respaldo: Mapa anidado window.torrentPeerWallets (Map<infoHash, Map<peerId, data>>)
  if (unificados.size === 0 && window.torrentPeerWallets instanceof Map) {
    window.torrentPeerWallets.forEach((peersMap, infoHash) => {
      const tHash = String(infoHash || "").trim().toLowerCase();
      if (targetHash && tHash !== targetHash) return;
      if (!(peersMap instanceof Map)) return;

      peersMap.forEach((val, peerId) => {
        if (peerId === "creator") return;
        const wallet = typeof val === "object" ? val.wallet : val;

        unificados.set(`${peerId}_${tHash}`, {
          id: String(peerId),
          infoHash: tHash,
          torrentName: tHash.slice(0, 12),
          piezas: calcularPiezas16KBPeer(val),
          unsettledChunks16KB: 0,
          wallet: String(wallet || "").trim(),
          trustState: val?.trustState || "TRUST_ALLY",
          pgpFingerprint: String(val?.pgpFingerprint || "").trim()
        });
      });
    });
  }

  // 3. Respaldo: Mapa plano legacy window.peerWallets
  if (unificados.size === 0 && !targetHash && window.peerWallets instanceof Map) {
    window.peerWallets.forEach((val, peerKey) => {
      const wallet = typeof val === "object" ? val.wallet : val;
      unificados.set(String(peerKey), {
        id: String(peerKey),
        infoHash: "",
        torrentName: "",
        piezas: calcularPiezas16KBPeer(val),
        unsettledChunks16KB: 0,
        wallet: String(wallet || "").trim(),
        trustState: "TRUST_ALLY",
        pgpFingerprint: ""
      });
    });
  }

  return Array.from(unificados.values());
}

/**
 * Renderiza la tabla de peers delegando al Web Component NanflixDetailsPanel
 * o escribiendo directamente sobre #peers-table-body.
 */
function renderizarTablaPeers(filterInfoHash = "") {
  const listaPeers = recopilarPeersActivosUnificados(filterInfoHash);
  const panelComponent = document.querySelector("nanflix-details-panel");

  if (panelComponent && typeof panelComponent.actualizarPeersTabla === "function") {
    panelComponent.actualizarPeersTabla(listaPeers);
  }

  const tbody = document.getElementById("peers-table-body");
  if (!tbody) return;

  if (!tbody._ptqviCopyBound) {
    tbody._ptqviCopyBound = true;
    tbody.addEventListener("click", async (e) => {
      const copyBtn = e.target.closest("[data-copy-peer-wallet]");
      if (!copyBtn) return;
      const wallet = copyBtn.getAttribute("data-copy-peer-wallet") || "";
      if (!wallet) return;

      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(wallet);
        }
        window.registrarHandshakeLog?.("📋 Dirección Nano del peer copiada.", "exito");
      } catch {
        // Fallback silencioso
      }
    });
  }

  tbody.textContent = "";

  if (listaPeers.length === 0) {
    const emptyRow = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 3;
    td.className = "p-4 text-center text-slate-400";
    td.textContent = window.appState?.selectedInfoHash
      ? "No hay peers conectados en la bobina seleccionada."
      : "No hay peers ni billeteras registradas en el enjambre actual.";
    emptyRow.appendChild(td);
    tbody.appendChild(emptyRow);
    return;
  }

  const fragment = document.createDocumentFragment();

  listaPeers.forEach((peer) => {
    const tr = document.createElement("tr");
    tr.className = "border-b border-slate-800/70 hover:bg-slate-800/50 transition-colors";

    // 1. Identificador Peer + Rol PGP
    const tdPeer = document.createElement("td");
    tdPeer.className = "p-2 text-cyan-400 font-mono";
    tdPeer.title = [
      `Peer: ${peer.id}`,
      peer.torrentName ? `Bobina: ${peer.torrentName}` : "",
      peer.pgpFingerprint ? `PGP: ${peer.pgpFingerprint}` : ""
    ]
      .filter(Boolean)
      .join(" | ");

    const shortId = peer.id.length > 14 ? `${peer.id.substring(0, 14)}...` : peer.id;
    const idSpan = document.createElement("span");
    idSpan.textContent = shortId;
    tdPeer.appendChild(idSpan);

    if (peer.trustState === "TRUST_MINGUERO") {
      const badge = document.createElement("span");
      badge.className = "ml-1.5 text-emerald-400 font-bold";
      badge.textContent = "[MINGUERO]";
      tdPeer.appendChild(badge);
    } else if (peer.trustState === "TRUST_MITA") {
      const badge = document.createElement("span");
      badge.className = "ml-1.5 text-rose-400 font-bold";
      badge.textContent = "[LA MITA]";
      tdPeer.appendChild(badge);
    }

    // 2. Piezas de 16 KB
    const tdPiezas = document.createElement("td");
    tdPiezas.className = "p-2 text-amber-400 font-bold font-mono";
    tdPiezas.textContent = `${peer.piezas} pzs`;

    // 3. Wallet Nano (o aviso de bloqueo por La Mita)
    const tdWallet = document.createElement("td");
    const isSanctioned = peer.trustState === "TRUST_MITA";
    tdWallet.className = isSanctioned
      ? "p-2 text-rose-400 font-mono"
      : "p-2 text-emerald-400 font-mono";

    if (peer.wallet) {
      const shortWallet =
        peer.wallet.length > 24
          ? `${peer.wallet.slice(0, 12)}...${peer.wallet.slice(-6)}`
          : peer.wallet;

      const walletSpan = document.createElement("span");
      walletSpan.title = peer.wallet;
      walletSpan.textContent = isSanctioned
        ? `${shortWallet} (BLOQUEADO POR MITA)`
        : shortWallet;
      tdWallet.appendChild(walletSpan);

      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.setAttribute("data-copy-peer-wallet", peer.wallet);
      copyBtn.title = "Copiar dirección Nano";
      copyBtn.className =
        "ml-2 bg-slate-800 hover:bg-slate-700 text-cyan-400 px-1.5 py-0.5 rounded border border-slate-700/80";
      copyBtn.textContent = "📋";
      tdWallet.appendChild(copyBtn);
    } else {
      tdWallet.textContent = isSanctioned
        ? "Sin wallet (BLOQUEADO POR MITA)"
        : "Pendiente handshake BEP-10...";
    }

    tr.appendChild(tdPeer);
    tr.appendChild(tdPiezas);
    tr.appendChild(tdWallet);

    fragment.appendChild(tr);
  });

  tbody.appendChild(fragment);
}

// Compatibilidad opcional si algún contenedor usa <nanflix-peerwallets>
if (!customElements.get("nanflix-peerwallets")) {
  class NanflixPeerWallets extends HTMLElement {
    renderizar(_peers, infoHash = "") {
      renderizarTablaPeers(infoHash);
    }
  }
  customElements.define("nanflix-peerwallets", NanflixPeerWallets);
}

// Sincronización reactiva cuando llega nueva telemetría o se selecciona otra bobina
document.addEventListener("ptqvi:torrents-updated", () => {
  renderizarTablaPeers();
});

document.addEventListener("ptqvi:torrent-selected", (e) => {
  const infoHash = e.detail?.infoHash || "";
  renderizarTablaPeers(infoHash);
});

// Exposición global compatible con el sistema
window.renderizarTablaPeers = renderizarTablaPeers;
window.recopilarPeersActivosUnificados = recopilarPeersActivosUnificados;
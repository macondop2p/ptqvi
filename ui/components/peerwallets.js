/* ========================================================================
   PTQVI NODE — SINCRONIZADOR Y VISUALIZADOR DE PEERS, WALLETS XNO & PGP
   ubicacion: C:\xampp\htdocs\ptqvi\ui\components\peerwallets.js
   ======================================================================== */

/**
 * Recopila y unifica todos los peers activos desde:
 * 1. window.appState.torrents (telemetría en vivo del demonio PTQVI /api/torrents)
 * 2. window.torrentPeerWallets (mapa legacy agrupado por infoHash)
 * 3. window.peerWallets (mapa plano legacy)
 */
function recopilarPeersActivosUnificados() {
  const unificados = new Map();

  // 1. Fuente primaria: Enjambres activos del demonio PTQVI
  const torrents = Array.isArray(window.appState?.torrents) ? window.appState.torrents : [];
  for (const t of torrents) {
    if (!Array.isArray(t.peers)) continue;
    for (const p of t.peers) {
      const peerId = String(p.peerId || "peer-desconocido");
      const key = `${peerId}_${t.infoHash || ""}`;
      const piezas = Math.round((Number(p.uploadedPieces) || 0) + (Number(p.downloadedPieces) || 0));

      unificados.set(key, {
        id: peerId,
        infoHash: t.infoHash || "",
        torrentName: t.name || "",
        piezas,
        wallet: p.wallet || "",
        trustState: p.trustState || "TRUST_ALLY",
        pgpFingerprint: p.pgpFingerprint || ""
      });
    }
  }

  // 2. Respaldo: Mapa anidado window.torrentPeerWallets (Map<infoHash, Map<peerId, data>>)
  if (unificados.size === 0 && window.torrentPeerWallets instanceof Map) {
    window.torrentPeerWallets.forEach((peersMap, infoHash) => {
      if (!(peersMap instanceof Map)) return;
      peersMap.forEach((val, peerId) => {
        if (peerId === "creator") return;
        const wallet = typeof val === "object" ? val.wallet : val;
        const piezas = typeof val === "object"
          ? Math.round((Number(val.uploadedPieces) || 0) + (Number(val.downloadedPieces) || 0) + (Number(val.piezas) || 0))
          : 0;

        unificados.set(`${peerId}_${infoHash}`, {
          id: String(peerId),
          infoHash,
          piezas,
          wallet: String(wallet || ""),
          trustState: val?.trustState || "TRUST_ALLY",
          pgpFingerprint: val?.pgpFingerprint || ""
        });
      });
    });
  }

  // 3. Respaldo: Mapa plano legacy window.peerWallets
  if (unificados.size === 0 && window.peerWallets instanceof Map) {
    window.peerWallets.forEach((val, peerKey) => {
      const wallet = typeof val === "object" ? val.wallet : val;
      const piezas = typeof val === "object" ? Math.round(Number(val.piezas) || 0) : 0;
      unificados.set(String(peerKey), {
        id: String(peerKey),
        piezas,
        wallet: String(wallet || ""),
        trustState: "TRUST_ALLY",
        pgpFingerprint: ""
      });
    });
  }

  return Array.from(unificados.values());
}

/**
 * Renderiza la tabla de peers delegando al Web Component NanflixDetailsPanel
 * o escribiendo directamente sobre #peers-table-body si aún no está definido.
 */
function renderizarTablaPeers() {
  const listaPeers = recopilarPeersActivosUnificados();
  const panelComponent = document.querySelector("nanflix-details-panel");

  if (panelComponent && typeof panelComponent.actualizarPeersTabla === "function") {
    panelComponent.actualizarPeersTabla(listaPeers);
    return;
  }

  const tbody = document.getElementById("peers-table-body");
  if (!tbody) return;

  tbody.textContent = "";

  if (listaPeers.length === 0) {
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

  listaPeers.forEach((peer) => {
    const tr = document.createElement("tr");

    // 1. Identificador Peer + Rol PGP
    const tdPeer = document.createElement("td");
    tdPeer.className = "p-2 text-cyan-400 font-mono";
    tdPeer.title = peer.pgpFingerprint ? `PGP: ${peer.pgpFingerprint}` : peer.id;
    const shortId = peer.id.length > 12 ? `${peer.id.substring(0, 12)}...` : peer.id;
    const roleTag =
      peer.trustState === "TRUST_MINGUERO"
        ? " [MINGUERO]"
        : peer.trustState === "TRUST_MITA"
        ? " [LA MITA]"
        : "";
    tdPeer.textContent = `${shortId}${roleTag}`;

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
    tdWallet.textContent = isSanctioned
      ? `${peer.wallet || "Sin wallet"} (BLOQUEADO POR MITA)`
      : peer.wallet || "Pendiente handshake BEP-10...";

    tr.appendChild(tdPeer);
    tr.appendChild(tdPiezas);
    tr.appendChild(tdWallet);

    fragment.appendChild(tr);
  });

  tbody.appendChild(fragment);
}

// Sincronización reactiva automática cuando ui/app.js recibe nueva telemetría del nodo
document.addEventListener("ptqvi:torrents-updated", () => {
  const tabPeers = document.getElementById("tab-content-peers");
  if (tabPeers && !tabPeers.classList.contains("hidden")) {
    renderizarTablaPeers();
  }
});

// Exposición global compatible con el sistema
window.renderizarTablaPeers = renderizarTablaPeers;
window.recopilarPeersActivosUnificados = recopilarPeersActivosUnificados;
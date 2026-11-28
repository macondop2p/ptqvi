# PTQVI — Nodo Dedicado P2P, Streaming y Liquidación Nano (XNO)

**PTQVI** es el software de nodo dedicado del ecosistema **Macondo P2P** para operar en **Windows, servidores Linux y Android (Termux)** sin las restricciones de memoria ni ciclo de vida de un navegador web. Integra un *tracker* WebSocket, motor persistente de siembra y descarga con **WebTorrent**, extensión *wire* **BEP-10** (`nanflix_xno_wire`) con contabilidad exacta por bloques de **16 KB** (`16384` bytes), verificación de confianza **PGP** (*Mita* y *Mingueros*) y puente criptográfico con la red **Nano (XNO)**.

---

## Arquitectura del Nodo

* **Tracker P2P (`src/tracker/tracker.js`):** coordinación de *swarms* y señalización para clientes WebTorrent/WebRTC.
* **Motor de Siembra y Persistencia (`src/p2p/seeder-engine.js`):** gestión de bobinas en disco (`./data/torrents/` y registro persistente) con restauración automática al reiniciar el demonio.
* **Extensión Wire BEP-10 (`src/p2p/wire-handshake.js`):** intercambio de direcciones `nano_` e identidad PGP, resolución de confianza (*Mita* / *Mingueros*) y auditoría de bloques de 16 KB.
* **Motor de Liquidación (`src/p2p/wire-payment.js`):** cálculo de cuotas por pieza de 16 KB, liquidación periódica y reparto entre creadores y nodos sembradores.
* **Puente y Billetera Nano (`src/nano/wallet.js`, `src/nano/recep-envios.js`):** gestión de direcciones `nano_`, recepción automática (*pocket receivable*) y ejecución/verificación de lotes *on-chain* vía RPC.
* **Confianza PGP (`src/pgp/trust-verifier.js`):** validación de huellas PGP, seguimiento de trabajo de *Mita* y políticas de confianza.
* **Demonio, CLI y API HTTP (`src/daemon.js`, `bin/ptqvi-cli.js`, `src/api/http-server.js`):** arranque orquestado del nodo, control por línea de comandos y consulta/administración local.

---

## Estructura del Repositorio

```text
ptqvi/
├── bin/
│   └── ptqvi-cli.js           # Interfaz de línea de comandos del nodo
├── config/
│   └── default.json           # Configuración base (puertos, rutas de datos, P2P, Nano, PGP)
├── src/
│   ├── api/
│   │   └── http-server.js     # Servidor HTTP local del demonio
│   ├── nano/
│   │   ├── recep-envios.js    # Recepción automática y envío de lotes en Nano (XNO)
│   │   └── wallet.js          # Utilidades de billetera y enlaces magnet
│   ├── p2p/
│   │   ├── seeder-engine.js   # Siembra persistente y restauración de bobinas
│   │   ├── wire-handshake.js  # Extensión BEP-10 nanflix_xno_wire y métricas de 16 KB
│   │   └── wire-payment.js    # Contabilidad económica y liquidación
│   ├── pgp/
│   │   └── trust-verifier.js  # Verificación de reputación PGP (Mita / Mingueros)
│   ├── tracker/
│   │   └── tracker.js         # Servidor tracker WebTorrent
│   └── daemon.js              # Orquestador principal del nodo PTQVI
├── ui/
│   ├── index.html             # Panel/interfaz asociada del nodo
│   └── styles.css
├── package.json
└── .gitignore
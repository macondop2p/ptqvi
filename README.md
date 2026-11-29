# PTQVI — Nodo Dedicado P2P, Streaming y Liquidación Nano (XNO)

**PTQVI** es el software de nodo dedicado del ecosistema **Macondo P2P** para operar en **Windows, servidores Linux y Android (Termux)** sin las restricciones de memoria ni ciclo de vida de un navegador web[cite: 1, 23]. Integra un *tracker* WebSocket, motor persistente de siembra y descarga con **WebTorrent**, extensión *wire* **BEP-10** (`nanflix_xno_wire`) con contabilidad exacta por bloques de **16 KB** (`16384` bytes), verificación de confianza **PGP** (*Mita* y *Mingueros*) y puente criptográfico con la red **Nano (XNO)**[cite: 1, 23].

---

## Arquitectura del Nodo

- **Tracker P2P (`src/tracker/tracker.js`):** coordinación de *swarms* y señalización para clientes WebTorrent/WebRTC[cite: 1, 23].
- **Motor de Siembra y Persistencia (`src/p2p/seeder-engine.js`):** gestión de bobinas en disco (`./data/torrents/` y registro persistente) con restauración automática al reiniciar el demonio[cite: 1, 23].
- **Extensión Wire BEP-10 (`src/p2p/wire-handshake.js`):** intercambio de direcciones `nano_` e identidad PGP, resolución de confianza (*Mita* / *Mingueros*) y auditoría de bloques de 16 KB[cite: 1, 23].
- **Motor de Liquidación (`src/p2p/wire-payment.js`):** cálculo de cuotas por pieza de 16 KB, liquidación periódica y reparto entre creadores y nodos sembradores[cite: 1, 23].
- **Puente y Billetera Nano (`src/nano/wallet.js`, `src/nano/recep-envios.js`):** gestión de direcciones `nano_`, recepción automática (*pocket receivable*) y ejecución/verificación de lotes *on-chain* vía RPC[cite: 1, 23].
- **Confianza PGP (`src/pgp/trust-verifier.js`):** validación de huellas PGP, seguimiento de trabajo de *Mita* y políticas de confianza.
- **Demonio, CLI y API HTTP (`src/daemon.js`, `bin/ptqvi-cli.js`, `src/api/http-server.js`):** arranque orquestado del nodo, control por línea de comandos y consulta/administración local[cite: 1, 23].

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

```

---

## Procedimientos de Instalación

### Requisitos Previos

* **Node.js `>= 18.0.0**` y **npm**.
* Puertos locales disponibles por defecto: `8000` (Tracker WebSocket) y `9000` (API HTTP y panel web).



### 1. Windows (PowerShell)

1. Ubícate en el directorio del repositorio y comprueba la versión de Node.js:
```powershell
cd C:\xampp\htdocs\ptqvi
node -v

```


2. Instala las dependencias del nodo:
```powershell
npm install

```


*(Si algún paquete nativo opcional falla por falta de herramientas de compilación en Windows, ejecuta `npm install --no-optional`)*.


3. Asegúrate de que `config/default.json` esté guardado en **UTF-8 sin BOM** para evitar errores de `JSON.parse`:
```powershell
$cfgPath = Resolve-Path .\config\default.json
$content = Get-Content$cfgPath -Raw
[System.IO.File]::WriteAllText($cfgPath,$content, (New-Object System.Text.UTF8Encoding $false))

```


4. Verifica la sintaxis ESM de los scripts y arranca el demonio:
```powershell
Get-ChildItem -Path .\bin, .\src, .\ui -Recurse -Filter *.js | ForEach-Object { node --check $_.FullName }
npm start

```



### 2. Servidores Linux

1. Instala Node.js `>= 18` y Git según tu distribución (ejemplo en Debian/Ubuntu):
```bash
sudo apt update && sudo apt install -y nodejs npm git

```


2. Clona el repositorio, instala dependencias y ajusta `config/default.json`:
```bash
git clone [https://github.com/macondop2p/ptqvi.git](https://github.com/macondop2p/ptqvi.git)
cd ptqvi
npm install

```


3. Inicia el demonio (o gestiona el proceso con `systemd` / `pm2`):
```bash
node ./bin/ptqvi-cli.js start

```
---

## Configuración y Verificación

1. Revisa `config/default.json` para ajustar `network.trackerWsPort` (`8000`), `network.apiHttpPort` (`9000`), `storage.dataDir` (`./data`), `nano.rpcUrl` (`http://127.0.0.1:7076`) y `nano.nodeWalletAddress`.


2. Abre `http://127.0.0.1:9000/` en el navegador para acceder a la interfaz web del nodo y consulta la telemetría en `http://127.0.0.1:9000/api/status`.

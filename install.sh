#!/usr/bin/env bash
set -euo pipefail

APP_DIR="/opt/ptqvi"
CONF_DIR="/etc/ptqvi"
DATA_DIR="/var/lib/ptqvi"
SERVICE_USER="ptqvi"

echo "=== Instalando Nodo PTQVI en el sistema ==="

# 1. Verificar Node.js >= 18
if ! command -v node >/dev/null 2>&1; then
  echo "[PTQVI] Node.js no detectado. Instalando Node.js 20 LTS..."
  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
  sudo apt-get install -y nodejs build-essential python3
fi

NODE_MAJOR=$(node -v | sed 's/v//' | cut -d. -f1)
if [ "$NODE_MAJOR" -lt 18 ]; then
  echo "[ERROR] Se requiere Node.js >= 18 (actual: $(node -v))."
  exit 1
fi

# 2. Crear usuario del sistema y estructura FHS
id -u "$SERVICE_USER" >/dev/null 2>&1 || sudo useradd --system --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER"
sudo mkdir -p "$APP_DIR" "$CONF_DIR" "$DATA_DIR/torrents"

# 3. Copiar archivos del nodo
sudo cp -r bin src ui scripts package.json "$APP_DIR/"
[ -f package-lock.json ] && sudo cp package-lock.json "$APP_DIR/"

# 4. Instalar dependencias nativas de Linux (incluye node-datachannel para WebRTC)
cd "$APP_DIR"
if [ -f package-lock.json ]; then
  sudo npm ci --omit=optional
else
  sudo npm install --omit=optional
fi
[ -f scripts/patch-webtorrent.js ] && sudo node scripts/patch-webtorrent.js

# 5. Copiar configuración global si no existe
if [ ! -f "$CONF_DIR/default.json" ]; then
  sudo cp "$OLDPWD/config/default.json" "$CONF_DIR/default.json"
fi

if [ ! -f "$CONF_DIR/ptqvi.env" ]; then
  sudo tee "$CONF_DIR/ptqvi.env" >/dev/null <<EOF
PTQVI_CONFIG=/etc/ptqvi/default.json
PTQVI_NODE_NAME=PTQVI-LINUX-RECEPTOR
PTQVI_HOST=0.0.0.0
PTQVI_HTTP_PORT=9000
PTQVI_TRACKER_PORT=8000
# PTQVI_KEYSTORE_PASS=tu_clave_aqui
# PTQVI_NANO_RPC_KEY=tu_api_key_aqui
EOF
fi

# 6. Permisos y enlace global CLI
sudo chown -R "$SERVICE_USER:$SERVICE_USER" "$APP_DIR" "$DATA_DIR"
sudo chown -R root:"$SERVICE_USER" "$CONF_DIR"
sudo chmod 640 "$CONF_DIR/default.json" "$CONF_DIR/ptqvi.env"
sudo chmod +x "$APP_DIR/bin/ptqvi-cli.js"
sudo ln -sf "$APP_DIR/bin/ptqvi-cli.js" /usr/local/bin/ptqvi

# 7. Registrar unidad systemd
sudo tee /etc/systemd/system/ptqvi.service >/dev/null <<EOF
[Unit]
Description=PTQVI Node - P2P WebTorrent & Nano XNO Daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$SERVICE_USER
Group=$SERVICE_USER
WorkingDirectory=$APP_DIR
EnvironmentFile=$CONF_DIR/ptqvi.env
ExecStart=/usr/bin/node $APP_DIR/bin/ptqvi-cli.js start --data-dir $DATA_DIR
Restart=always
RestartSec=5
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
EOF

# 8. Abrir puertos en UFW si el firewall está activo
if command -v ufw >/dev/null 2>&1 && sudo ufw status | grep -q "Status: active"; then
  sudo ufw allow 8000/tcp comment "PTQVI WebSocket Tracker"
  sudo ufw allow 9000/tcp comment "PTQVI HTTP API y La Tulpa"
fi

sudo systemctl daemon-reload
sudo systemctl enable ptqvi.service
echo "=== Instalación completada. Edita /etc/ptqvi/default.json y ejecuta: sudo systemctl start ptqvi ==="
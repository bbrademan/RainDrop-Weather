#!/usr/bin/env bash
# ViriDrop weather server: one-time setup for a fresh Ubuntu 24.04 DigitalOcean Droplet.
#
# Run as root on the Droplet:
#   curl -fsSL https://raw.githubusercontent.com/bbrademan/RainDrop-Weather/xweather/deploy/setup-droplet.sh | bash
#
# Safe to run again: it updates the code, rebuilds and restarts the service.
set -euo pipefail

# One or more host names, comma-separated (Caddy gets an HTTPS certificate for each).
DOMAIN="${DOMAIN:-weather.viridrop.com, weather.visual-av.com}"
REPO="${REPO:-https://github.com/bbrademan/RainDrop-Weather.git}"
BRANCH="${BRANCH:-xweather}"
APP_DIR=/opt/raindrop-weather
DATA_DIR=/var/lib/raindrop-weather
SVC_USER=raindrop

step() { printf '\n=== %s ===\n' "$1"; }
[ "$(id -u)" -eq 0 ] || { echo "Run this as root."; exit 1; }
export DEBIAN_FRONTEND=noninteractive

step "1/8 Swap (1 GB safety margin for the 512 MB Droplet)"
if ! swapon --show | grep -q /swapfile; then
	fallocate -l 1G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
	grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
swapon --show

step "2/8 System packages"
apt-get update -y
apt-get install -y ca-certificates curl gnupg git ufw debian-keyring debian-archive-keyring apt-transport-https

step "3/8 Node.js 24"
if ! node -v 2>/dev/null | grep -q '^v24\.'; then
	curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
	apt-get install -y nodejs
fi
node -v

step "4/8 Caddy (web server with automatic HTTPS)"
if ! command -v caddy >/dev/null; then
	curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
	curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
	apt-get update -y
	apt-get install -y caddy
fi
caddy version

step "5/8 Service user and code"
id -u "$SVC_USER" >/dev/null 2>&1 || useradd --system --home "$APP_DIR" --shell /usr/sbin/nologin "$SVC_USER"
mkdir -p "$DATA_DIR"
# The code is owned by $SVC_USER; tell git (run here as root) that the folder is trusted.
git config --global --get-all safe.directory | grep -qx "$APP_DIR" || git config --global --add safe.directory "$APP_DIR"
if [ -d "$APP_DIR/.git" ]; then
	git -C "$APP_DIR" fetch --quiet origin "$BRANCH"
	git -C "$APP_DIR" checkout --quiet "$BRANCH"
	git -C "$APP_DIR" reset --quiet --hard "origin/$BRANCH"
else
	git clone --quiet --branch "$BRANCH" "$REPO" "$APP_DIR"
fi
git -C "$APP_DIR" log --oneline -1

step "6/8 Build (takes a few minutes)"
cd "$APP_DIR"
npm ci --no-audit --no-fund
npm run build
if [ ! -f "$APP_DIR/.env" ]; then
	cat > "$APP_DIR/.env" <<EOF
# RainDrop weather server settings
HOST=127.0.0.1
PORT=3000
LOG_LEVEL=info
# Xweather is the default; each controller sends its owner's own key.
WEATHER_PROVIDER=XW
XWEATHER_API_KEY=
PERSISTENCE_LOCATION=$DATA_DIR
GEOCODER_CACHE_FILE=$DATA_DIR/geocoderCache.json
EOF
fi
chown -R "$SVC_USER:$SVC_USER" "$APP_DIR" "$DATA_DIR"
chmod 600 "$APP_DIR/.env"

step "7/8 Services"
cat > /etc/systemd/system/raindrop-weather.service <<EOF
[Unit]
Description=RainDrop weather server
After=network-online.target
Wants=network-online.target

[Service]
User=$SVC_USER
WorkingDirectory=$APP_DIR
ExecStart=/usr/bin/node dist/index.cjs
Restart=always
RestartSec=5
Environment=NODE_ENV=production
NoNewPrivileges=true
ProtectSystem=full
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF
cat > /etc/caddy/Caddyfile <<EOF
$DOMAIN {
	encode gzip
	reverse_proxy 127.0.0.1:3000
}
EOF
systemctl daemon-reload
systemctl enable --now raindrop-weather
systemctl restart raindrop-weather
systemctl reload caddy || systemctl restart caddy

step "8/8 Firewall (SSH, HTTP, HTTPS only)"
ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable
ufw status

step "Check"
sleep 3
if curl -fsS -m 10 "http://127.0.0.1:3000/" >/dev/null 2>&1 || curl -sS -m 10 -o /dev/null -w '%{http_code}' "http://127.0.0.1:3000/" | grep -qv '^000$'; then
	echo "Weather server is running on port 3000."
else
	echo "Weather server did not answer. See: journalctl -u raindrop-weather -n 50"
fi
echo
echo "Done. In a minute or two, each of these should answer over HTTPS with a valid certificate: $DOMAIN"
echo "Logs: journalctl -u raindrop-weather -f      Caddy: journalctl -u caddy -n 50"

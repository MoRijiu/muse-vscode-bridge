#!/bin/bash
# muse-vscode-bridge relay deployment on server1 (test environment).
# Run as root on server1. Idempotent-ish: re-running replaces code, keeps env/data.
set -euo pipefail

APP_DIR=/opt/muse-vscode-bridge
DATA_DIR=/var/lib/muse-vscode-bridge
ENV_FILE=/etc/morijiu/bridge.env
SITE=bridge.test.morijiu.cn

mkdir -p "$APP_DIR" "$DATA_DIR" /etc/morijiu
mkdir -p "/www/sites/$SITE/log" "/www/sites/$SITE/index"

# 1) Code (tarball already uploaded to /tmp/relay-deploy.tgz)
tar -xzf /tmp/relay-deploy.tgz -C "$APP_DIR"
cd "$APP_DIR/relay"
npm install --omit=dev --no-audit --no-fund --registry https://registry.npmmirror.com >/dev/null
echo "npm install done"

# 2) Tokens: generate once, keep on change-free reruns
if [ ! -f "$ENV_FILE" ]; then
  ADMIN=$(openssl rand -hex 32)
  MUSE=$(openssl rand -hex 32)
  printf 'BRIDGE_ADMIN_TOKEN=%s\nBRIDGE_MUSE_TOKEN=%s\nPORT=8787\nHOST=127.0.0.1\nBRIDGE_DATA_FILE=%s/relay.json\n' \
    "$ADMIN" "$MUSE" "$DATA_DIR" > "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  echo "env created"
else
  echo "env kept"
fi

# 3) systemd unit
cat > /etc/systemd/system/muse-bridge-relay.service <<'UNIT'
[Unit]
Description=muse-vscode-bridge relay (test)
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/muse-vscode-bridge/relay
EnvironmentFile=/etc/morijiu/bridge.env
ExecStart=/usr/bin/node /opt/muse-vscode-bridge/relay/src/index.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable muse-bridge-relay >/dev/null 2>&1 || true
systemctl restart muse-bridge-relay
sleep 1
systemctl is-active muse-bridge-relay
curl -s http://127.0.0.1:8787/health; echo

# 4) openresty vhost (mirrors yiqi-api.test pattern + WebSocket upgrade)
cat > "/www/conf.d/$SITE.conf" <<'CONF'
server {
    listen 80 ;
    listen [::]:80 ;
    listen 443 ssl ;
    listen [::]:443 ssl ;
    server_name bridge.test.morijiu.cn;
    access_log /www/sites/bridge.test.morijiu.cn/log/access.log main;
    error_log /www/sites/bridge.test.morijiu.cn/log/error.log;
    location ~ ^/(\.user.ini|\.htaccess|\.git|\.env|\.svn|\.project|LICENSE|README.md) {
        return 404;
    }
    location ^~ /.well-known/acme-challenge {
        allow all;
        root /usr/share/nginx/html;
    }
    http2 on;
    if ($scheme = http) {
        return 301 https://$host$request_uri;
    }
    ssl_certificate /www/sites/auth.test.morijiu.cn/ssl/fullchain.pem;
    ssl_certificate_key /www/sites/auth.test.morijiu.cn/ssl/privkey.pem;
    ssl_protocols TLSv1.3 TLSv1.2;
    ssl_prefer_server_ciphers off;
    ssl_session_cache shared:SSL:10m;
    ssl_session_timeout 10m;
    error_page 497 https://$host$request_uri;
    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains";
    location ^~ / {
        proxy_pass http://127.0.0.1:8787;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Port $server_port;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 3600s;
    }
}
CONF

CID=$(docker ps --format '{{.Names}}' | grep -i openresty | head -1)
echo "openresty container: $CID"
docker exec "$CID" openresty -t
docker exec "$CID" openresty -s reload
echo "vhost reloaded"

# 5) Local HTTPS verification through the vhost
sleep 1
curl -s --resolve bridge.test.morijiu.cn:443:127.0.0.1 https://bridge.test.morijiu.cn/health; echo
echo "SETUP DONE"

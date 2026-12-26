#!/usr/bin/env bash
set -Eeuo pipefail

# 番茄钟国内直连部署脚本：本地打包静态文件，上传 VPS 并走 Cloudflare Tunnel。
PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST_TARBALL="${DIST_TARBALL:-/private/tmp/pomodoro-dist.tgz}"
VPS_ENV="${VPS_ENV:-$PROJECT_ROOT/.env.vps.local}"
VPS_KEY="${VPS_KEY:-$HOME/Desktop/ChatGPT/项目/自建vps/vps_ed25519}"
KNOWN_HOSTS="${KNOWN_HOSTS:-$HOME/Desktop/ChatGPT/项目/自建vps/known_hosts}"
SERVER_SOURCE="$PROJECT_ROOT/server/static-server.mjs"

# 域名、VPS 地址、隧道 ID 都属于本地环境信息，换域名只改 .env.vps.local。
if test -f "$VPS_ENV"; then
  set -a
  # shellcheck disable=SC1090
  source "$VPS_ENV"
  set +a
fi
: "${VPS:?请在 $VPS_ENV 配置 VPS}"
: "${TUNNEL_ID:?请在 $VPS_ENV 配置 TUNNEL_ID}"
: "${POMODORO_HOST:?请在 $VPS_ENV 配置 POMODORO_HOST}"

test -s "$DIST_TARBALL" || {
  # 只打包页面实际引用的文件，遗留音频和旧版 HTML 不上线。
  tar -czf "$DIST_TARBALL" -C "$PROJECT_ROOT" index.html pomodoroWorker.js bgm.mp3 Summer.mp3 rest1.mp3 huanfeng.mp3
}
test -f "$SERVER_SOURCE"

ssh -i "$VPS_KEY" -o UserKnownHostsFile="$KNOWN_HOSTS" -o BatchMode=yes "$VPS" "cloudflared tunnel route dns --overwrite-dns '$TUNNEL_ID' '$POMODORO_HOST'"

scp -i "$VPS_KEY" -o UserKnownHostsFile="$KNOWN_HOSTS" -o BatchMode=yes "$DIST_TARBALL" "$VPS:/tmp/pomodoro-dist.tgz"
scp -i "$VPS_KEY" -o UserKnownHostsFile="$KNOWN_HOSTS" -o BatchMode=yes "$SERVER_SOURCE" "$VPS:/tmp/pomodoro-server.mjs"

ssh -i "$VPS_KEY" -o UserKnownHostsFile="$KNOWN_HOSTS" -o BatchMode=yes "$VPS" "POMODORO_HOST='$POMODORO_HOST' bash -s" <<'REMOTE'
set -Eeuo pipefail

install -d -m 755 /opt/pomodoro
id pomodoro >/dev/null 2>&1 || useradd --system --home /opt/pomodoro --shell /usr/sbin/nologin pomodoro

rm -rf /opt/pomodoro/dist.next
install -d -m 755 /opt/pomodoro/dist.next
tar -xzf /tmp/pomodoro-dist.tgz -C /opt/pomodoro/dist.next
test -f /opt/pomodoro/dist.next/index.html

backup="dist.bak-$(date -u +%Y%m%dT%H%M%SZ)"
if test -d /opt/pomodoro/dist; then
  mv /opt/pomodoro/dist "/opt/pomodoro/$backup"
fi
mv /opt/pomodoro/dist.next /opt/pomodoro/dist

install -m 755 /tmp/pomodoro-server.mjs /opt/pomodoro/static-server.mjs

cat > /etc/systemd/system/pomodoro.service <<'UNIT'
[Unit]
Description=Pomodoro static gateway
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=pomodoro
WorkingDirectory=/opt/pomodoro
Environment=PORT=8788
ExecStart=/usr/bin/node /opt/pomodoro/static-server.mjs /opt/pomodoro/dist
Restart=always
RestartSec=2
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT

python3 - <<'PY'
import os
from pathlib import Path

path = Path('/etc/cloudflared/config.yml')
text = path.read_text()
host = os.environ['POMODORO_HOST']
block = f'  - hostname: {host}\n    service: http://127.0.0.1:8788\n'
marker = '  - service: http_status:404'

if host not in text:
    if marker not in text:
        raise SystemExit('找不到 cloudflared 兜底规则')
    path.write_text(text.replace(marker, block + marker, 1))
PY

systemctl daemon-reload
systemctl enable --now pomodoro
systemctl restart pomodoro
sleep 1
systemctl is-active pomodoro
curl -fsS http://127.0.0.1:8788/healthz
curl -fsS -o /dev/null -w '\nlocal_static=%{http_code}\n' http://127.0.0.1:8788/

cloudflared tunnel ingress validate
systemctl restart cloudflared
sleep 2
systemctl is-active cloudflared
rm -f /tmp/pomodoro-dist.tgz /tmp/pomodoro-server.mjs
REMOTE

ssh -i "$VPS_KEY" -o UserKnownHostsFile="$KNOWN_HOSTS" -o BatchMode=yes "$VPS" 'systemctl is-active pomodoro cloudflared'
echo "部署完成：https://${POMODORO_HOST}/"

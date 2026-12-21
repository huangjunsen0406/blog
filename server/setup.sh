#!/usr/bin/env bash
set -euo pipefail

BASE_DIR="/www/wwwroot/blog-services"
NGINX_CONF="/www/server/panel/vhost/nginx/junsen.online.conf"

echo "=== [1/6] Checking system memory & Node.js >= 20 ==="
free -m || true

find_node20() {
  local candidates=()
  if command -v node >/dev/null 2>&1; then
    candidates+=("$(command -v node)")
  fi
  for p in \
    /www/server/nodejs/v2*/bin/node \
    /www/server/nvm/versions/node/v2*/bin/node \
    /root/.nvm/versions/node/v2*/bin/node \
    /usr/local/bin/node \
    /usr/bin/node; do
    [ -x "$p" ] && candidates+=("$p")
  done

  local best=""
  local best_major=0
  for bin in "${candidates[@]}"; do
    local ver major
    ver="$("$bin" -v 2>/dev/null || true)"
    major="$(echo "$ver" | sed -E 's/^v([0-9]+).*/\1/')"
    if [[ "$major" =~ ^[0-9]+$ ]] && [ "$major" -ge 20 ]; then
      if [ "$major" -gt "$best_major" ]; then
        best_major="$major"
        best="$bin"
      fi
    fi
  done
  echo "$best"
}

NODE_BIN="$(find_node20)"
if [ -z "$NODE_BIN" ]; then
  echo "ERROR: NEED_NODE_20 (No Node.js >= 20 found on server)"
  echo "Existing node binaries:"
  command -v node || true
  ls -d /www/server/nodejs/v* /www/server/nvm/versions/node/v* 2>/dev/null || true
  exit 2
fi

NODE_DIR="$(dirname "$NODE_BIN")"
export PATH="$NODE_DIR:$PATH"
echo "Using Node: $NODE_BIN ($("$NODE_BIN" -v))"
echo "Using npm:  $(command -v npm)"

echo "=== [2/6] Installing Twikoo (tkserver@2.0.20) ==="
mkdir -p "$BASE_DIR/twikoo/data" "$BASE_DIR/stats/data"
cd "$BASE_DIR/twikoo"
npm install --omit=dev --registry=https://registry.npmmirror.com

echo "=== [3/6] Checking PM2 ==="
PM2_BIN="$(command -v pm2 || true)"
if [ -z "$PM2_BIN" ]; then
  for p in "$NODE_DIR/pm2" /www/server/nodejs/v*/bin/pm2 /usr/local/bin/pm2; do
    if [ -x "$p" ]; then
      PM2_BIN="$p"
      break
    fi
  done
fi
if [ -z "$PM2_BIN" ]; then
  echo "Installing pm2 globally under $(npm prefix -g) ..."
  npm install -g pm2 --registry=https://registry.npmmirror.com
  PM2_BIN="$(npm prefix -g)/bin/pm2"
  ln -sf "$PM2_BIN" /usr/local/bin/pm2 2>/dev/null || true
fi
echo "Using PM2: $PM2_BIN ($("$PM2_BIN" -v))"

echo "=== [4/6] Writing PM2 ecosystem with absolute Node interpreter & starting services ==="
cat > "$BASE_DIR/ecosystem.config.cjs" <<EOF
module.exports = {
  apps: [
    {
      name: 'blog-twikoo',
      cwd: '$BASE_DIR/twikoo',
      script: './node_modules/.bin/tkserver',
      interpreter: '$NODE_BIN',
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      max_memory_restart: '256M',
      env: {
        NODE_ENV: 'production',
        TWIKOO_PORT: '8080',
        TWIKOO_DATA: '$BASE_DIR/twikoo/data',
        TWIKOO_THROTTLE: '250',
      },
    },
    {
      name: 'blog-stats',
      cwd: '$BASE_DIR/stats',
      script: './server.mjs',
      interpreter: '$NODE_BIN',
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      max_memory_restart: '128M',
      env: {
        NODE_ENV: 'production',
        STATS_HOST: '127.0.0.1',
        STATS_PORT: '8081',
        STATS_DATA_FILE: '$BASE_DIR/stats/data/stats.json',
        STATS_BASE_SITE_UV: '15824',
        STATS_BASE_SITE_PV: '23305',
      },
    },
  ],
};
EOF

cd "$BASE_DIR"
"$PM2_BIN" delete blog-twikoo blog-stats >/dev/null 2>&1 || true
"$PM2_BIN" start "$BASE_DIR/ecosystem.config.cjs"
"$PM2_BIN" save

sleep 3
echo "--- Local health check ---"
TWIKOO_RES="$(curl -sS -m 5 http://127.0.0.1:8080/)"
STATS_RES="$(curl -sS -m 5 http://127.0.0.1:8081/health)"
echo "Twikoo local: $TWIKOO_RES"
echo "Stats  local: $STATS_RES"

if ! echo "$TWIKOO_RES" | grep -q '"code":100'; then
  echo "ERROR: Twikoo local health check failed"
  "$PM2_BIN" logs blog-twikoo --lines 30 --nostream || true
  exit 3
fi
if ! echo "$STATS_RES" | grep -q '"ok":true'; then
  echo "ERROR: Stats local health check failed"
  "$PM2_BIN" logs blog-stats --lines 30 --nostream || true
  exit 4
fi

echo "=== [5/6] Configuring Baota Nginx reverse proxy ==="
NGINX_BIN="$(command -v nginx || true)"
[ -z "$NGINX_BIN" ] && [ -x /www/server/nginx/sbin/nginx ] && NGINX_BIN="/www/server/nginx/sbin/nginx"

if [ ! -f "$NGINX_CONF" ]; then
  echo "ERROR: Nginx config not found at $NGINX_CONF"
  ls -la /www/server/panel/vhost/nginx/ || true
  exit 5
fi

BACKUP_FILE="${NGINX_CONF}.bak.$(date +%Y%m%d_%H%M%S)"
cp -a "$NGINX_CONF" "$BACKUP_FILE"
echo "Backed up Nginx config to $BACKUP_FILE"

"$NODE_BIN" - "$NGINX_CONF" <<'NODE_EOF'
const fs = require('fs');
const confPath = process.argv[2];
let conf = fs.readFileSync(confPath, 'utf8');

const BEGIN = '    # BEGIN BLOG_API_PROXY';
const END = '    # END BLOG_API_PROXY';
const BLOCK = `${BEGIN}
    location = /api/twikoo {
        proxy_pass http://127.0.0.1:8080/;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 30s;
        add_header Cache-Control "no-store" always;
    }

    location ^~ /api/twikoo/ {
        proxy_pass http://127.0.0.1:8080/;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 30s;
        add_header Cache-Control "no-store" always;
    }

    location = /api/stats {
        proxy_pass http://127.0.0.1:8081/api/stats;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 10s;
        add_header Cache-Control "no-store" always;
    }

    location ^~ /api/stats/ {
        proxy_pass http://127.0.0.1:8081/;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 10s;
        add_header Cache-Control "no-store" always;
    }
${END}`;

const existingRe = /[\t ]*# BEGIN BLOG_API_PROXY[\s\S]*?# END BLOG_API_PROXY/;
if (existingRe.test(conf)) {
  conf = conf.replace(existingRe, BLOCK);
} else {
  // Insert right before the first `location` line (safe inside Baota's single server block)
  const locIdx = conf.search(/^\s*location\s/m);
  if (locIdx !== -1) {
    conf = conf.slice(0, locIdx) + BLOCK + '\n\n' + conf.slice(locIdx);
  } else {
    const lastBrace = conf.lastIndexOf('}');
    if (lastBrace === -1) {
      throw new Error('Could not locate server block closing brace');
    }
    conf = conf.slice(0, lastBrace) + '\n' + BLOCK + '\n' + conf.slice(lastBrace);
  }
}

fs.writeFileSync(confPath, conf, 'utf8');
console.log('Updated Nginx config successfully');
NODE_EOF

if ! "$NGINX_BIN" -t; then
  echo "ERROR: nginx -t failed! Restoring backup..."
  cp -a "$BACKUP_FILE" "$NGINX_CONF"
  "$NGINX_BIN" -t || true
  exit 6
fi

"$NGINX_BIN" -s reload
echo "Nginx reloaded successfully!"

echo "=== [6/6] Public endpoint check ==="
sleep 1
echo "Public Twikoo: $(curl -sS -m 5 https://junsen.online/api/twikoo)"
echo "Public Stats:  $(curl -sS -m 5 'https://junsen.online/api/stats?path=/blog/hello-world/')"
"$PM2_BIN" list
free -m || true
echo "=== SETUP_ALL_OK ==="

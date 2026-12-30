#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# CrossData (cross-db) — Production VPS Deployment Script (Ubuntu / Debian)
#
# Installs Node.js 22, builds CrossData, configures a hardened systemd service
# on 127.0.0.1:4000, sets up Caddy with automatic HTTPS (including Wildcard SSL
# via Cloudflare DNS-01 for domains like *.crossdata.example.com), and configures
# UFW firewall.
#
# Usage (1-click install on a fresh Ubuntu / Debian VPS):
#   curl -fsSL https://raw.githubusercontent.com/novhun/cross-db-panel/main/deploy.sh | sudo bash
#
# Usage (non-interactive example for wildcard SSO):
#   curl -fsSL https://raw.githubusercontent.com/novhun/cross-db-panel/main/deploy.sh | sudo \
#     DOMAIN='*.crossdata.crosstech.asia' \
#     AUTH_MODE='sso' \
#     CLOUDFLARE_API_TOKEN='cf_token_here' \
#     APP_NAME='CrossData' \
#     bash
# ==============================================================================

if [[ "${EUID}" -ne 0 ]]; then
  echo "ERROR: Please run this script as root (e.g. sudo bash)." >&2
  exit 1
fi

if ! command -v apt-get >/dev/null 2>&1; then
  echo "ERROR: This script supports Ubuntu / Debian (apt-get required)." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || pwd)"
REPO_URL="${REPO_URL:-https://github.com/novhun/cross-db-panel.git}"
REPO_BRANCH="${REPO_BRANCH:-main}"
APP_USER="${APP_USER:-crossdb}"
APP_DIR="${APP_DIR:-/opt/cross-db}"
PORT="${PORT:-4000}"
ENV_FILE="${APP_DIR}/backend/.env"

HAS_TTY=false
if [[ -t 0 ]] || { [[ -r /dev/tty ]] && exec 3</dev/tty 2>/dev/null; }; then
  HAS_TTY=true
fi

info()  { printf '\033[1;34m[INFO]\033[0m %s\n' "$*"; }
ok()    { printf '\033[1;32m[OK]\033[0m %s\n' "$*"; }
warn()  { printf '\033[1;33m[WARN]\033[0m %s\n' "$*"; }
die()   { printf '\033[1;31m[ERROR]\033[0m %s\n' "$*" >&2; exit 1; }

read_existing_env() {
  local key="$1"
  if [[ -f "${ENV_FILE}" ]]; then
    grep -E "^${key}=" "${ENV_FILE}" | head -n 1 | cut -d= -f2- || true
  fi
}

prompt_default() {
  local var_name="$1"
  local prompt_text="$2"
  local default_val="${3:-}"
  local current="${!var_name:-}"
  if [[ -n "${current}" ]]; then
    return
  fi
  if [[ "${HAS_TTY}" != true ]]; then
    printf -v "${var_name}" '%s' "${default_val}"
    return
  fi
  local reply=""
  if [[ -n "${default_val}" ]]; then
    read -r -p "${prompt_text} [${default_val}]: " reply </dev/tty
    printf -v "${var_name}" '%s' "${reply:-${default_val}}"
  else
    read -r -p "${prompt_text}: " reply </dev/tty
    printf -v "${var_name}" '%s' "${reply}"
  fi
}

prompt_secret() {
  local var_name="$1"
  local prompt_text="$2"
  local default_val="${3:-}"
  local current="${!var_name:-}"
  if [[ -n "${current}" ]]; then
    return
  fi
  if [[ "${HAS_TTY}" != true ]]; then
    printf -v "${var_name}" '%s' "${default_val}"
    return
  fi
  local reply=""
  if [[ -n "${default_val}" ]]; then
    read -r -s -p "${prompt_text} [press Enter to keep/auto-generate]: " reply </dev/tty
    echo >/dev/tty
    printf -v "${var_name}" '%s' "${reply:-${default_val}}"
  else
    read -r -s -p "${prompt_text}: " reply </dev/tty
    echo >/dev/tty
    printf -v "${var_name}" '%s' "${reply}"
  fi
}

# ---- 1. Gather configuration -------------------------------------------------

EXISTING_HOSTS="$(read_existing_env ALLOWED_HOSTS)"
EXISTING_AUTH="$(read_existing_env AUTH_MODE)"
EXISTING_SSO_SECRET="$(read_existing_env SSO_SECRET)"
EXISTING_ENC_KEY="$(read_existing_env ENCRYPTION_KEY)"
EXISTING_APP_NAME="$(read_existing_env APP_NAME)"
EXISTING_RETURN_URL="$(read_existing_env RETURN_URL)"

echo
echo "=== CrossData (cross-db) Production Deploy ==="
echo

prompt_default DOMAIN "Domain (e.g. *.crossdata.crosstech.asia or studio.example.com)" "${EXISTING_HOSTS:-*.crossdata.crosstech.asia}"
DOMAIN="$(printf '%s' "${DOMAIN}" | tr '[:upper:]' '[:lower:]' | sed 's|^https\?://||; s|/.*$||; s/[[:space:]]//g')"
[[ -n "${DOMAIN}" ]] || die "DOMAIN is required."

IS_WILDCARD=false
if [[ "${DOMAIN}" == \*.* ]]; then
  IS_WILDCARD=true
fi

DEFAULT_AUTH="${EXISTING_AUTH:-$([[ "${IS_WILDCARD}" == true ]] && echo "sso" || echo "password")}"
prompt_default AUTH_MODE "Auth mode (sso | password | none)" "${DEFAULT_AUTH}"
case "${AUTH_MODE}" in
  sso|password|none) ;;
  *) die "AUTH_MODE must be one of: sso, password, none" ;;
esac

if [[ "${AUTH_MODE}" == "sso" ]]; then
  AUTO_SSO="${EXISTING_SSO_SECRET:-$(openssl rand -hex 32)}"
  prompt_secret SSO_SECRET "SSO_SECRET (shared with your cloud dashboard)" "${AUTO_SSO}"
  [[ "${#SSO_SECRET}" -ge 16 ]] || die "SSO_SECRET must be at least 16 characters."
elif [[ "${AUTH_MODE}" == "password" ]]; then
  prompt_default ADMIN_USER "Admin username" "admin"
  AUTO_PASS="$(openssl rand -base64 18 | tr -dc 'A-Za-z0-9' | head -c 20)"
  prompt_secret ADMIN_PASSWORD "Admin password" "${AUTO_PASS}"
  [[ -n "${ADMIN_PASSWORD}" ]] || die "ADMIN_PASSWORD is required when AUTH_MODE=password."
fi

if [[ "${IS_WILDCARD}" == true ]]; then
  EXISTING_CF_TOKEN=""
  if [[ -f /etc/caddy/cloudflare.env ]]; then
    EXISTING_CF_TOKEN="$(grep -E '^CLOUDFLARE_API_TOKEN=' /etc/caddy/cloudflare.env | head -n 1 | cut -d= -f2- || true)"
  fi
  prompt_secret CLOUDFLARE_API_TOKEN "Cloudflare API Token (optional — leave blank for automatic On-Demand HTTPS)" "${EXISTING_CF_TOKEN}"
fi

prompt_default APP_NAME "App brand name" "${EXISTING_APP_NAME:-CrossData}"
prompt_default RETURN_URL "Optional Console return URL (blank for none)" "${EXISTING_RETURN_URL:-}"
DISABLED_ENGINES="${DISABLED_ENGINES:-sqlite}"
SESSION_IDLE_MS="${SESSION_IDLE_MS:-1800000}"
ENCRYPTION_KEY="${ENCRYPTION_KEY:-${EXISTING_ENC_KEY:-$(openssl rand -hex 32)}}"

# ---- 2. Swap (for 1 GB RAM servers), system packages & Node.js 22 ------------

TOTAL_RAM_MB="$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo 2>/dev/null || echo 2048)"
if [[ "${TOTAL_RAM_MB}" -lt 1800 && ! -f /swapfile ]] && ! swapon --show | grep -q .; then
  info "Low RAM detected (${TOTAL_RAM_MB} MB); adding 1 GB swapfile for smooth builds..."
  fallocate -l 1G /swapfile 2>/dev/null || dd if=/dev/zero of=/swapfile bs=1M count=1024 status=none
  chmod 600 /swapfile
  mkswap /swapfile >/dev/null
  swapon /swapfile
  grep -q '/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  ok "1 GB swapfile enabled."
fi

info "Installing system packages..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq curl ca-certificates gnupg build-essential python3 git ufw rsync

NEED_NODE=true
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -v | sed 's/^v//' | cut -d. -f1)"
  if [[ "${NODE_MAJOR}" -ge 22 ]]; then
    NEED_NODE=false
    ok "Node.js $(node -v) already installed."
  fi
fi

if [[ "${NEED_NODE}" == true ]]; then
  info "Installing Node.js 22 LTS..."
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y -qq nodejs
  ok "Installed Node.js $(node -v)."
fi

# ---- 3. App user, source sync & build ---------------------------------------

if ! id -u "${APP_USER}" >/dev/null 2>&1; then
  info "Creating system user '${APP_USER}'..."
  useradd --system --home-dir "${APP_DIR}" --shell /usr/sbin/nologin "${APP_USER}"
fi

mkdir -p "${APP_DIR}"
if [[ -f "${SCRIPT_DIR}/package.json" && -d "${SCRIPT_DIR}/backend" && -d "${SCRIPT_DIR}/frontend" ]]; then
  if [[ "${SCRIPT_DIR}" != "${APP_DIR}" ]]; then
    info "Syncing local repository to ${APP_DIR}..."
    rsync -a --delete \
      --exclude '.git' \
      --exclude 'node_modules' \
      --exclude 'backend/node_modules' \
      --exclude 'frontend/node_modules' \
      --exclude 'backend/data' \
      --exclude 'backend/.env' \
      --exclude 'backend/dist' \
      --exclude 'frontend/dist' \
      "${SCRIPT_DIR}/" "${APP_DIR}/"
  fi
else
  if [[ -d "${APP_DIR}/.git" ]]; then
    info "Updating CrossData from ${REPO_URL} (${REPO_BRANCH})..."
    git -C "${APP_DIR}" fetch --depth 1 origin "${REPO_BRANCH}"
    git -C "${APP_DIR}" reset --hard "origin/${REPO_BRANCH}"
  else
    info "Cloning CrossData from ${REPO_URL} (${REPO_BRANCH})..."
    TMP_CLONE="$(mktemp -d)"
    git clone --depth 1 --branch "${REPO_BRANCH}" "${REPO_URL}" "${TMP_CLONE}"
    git -C "${TMP_CLONE}" rev-parse --short=7 HEAD > "${APP_DIR}/.commit" 2>/dev/null || true
    rsync -a --delete \
      --exclude 'backend/data' \
      --exclude 'backend/.env' \
      --exclude '.commit' \
      "${TMP_CLONE}/" "${APP_DIR}/"
    rm -rf "${TMP_CLONE}"
  fi
fi
if [[ -d "${APP_DIR}/.git" ]]; then
  git -C "${APP_DIR}" rev-parse --short=7 HEAD > "${APP_DIR}/.commit" 2>/dev/null || true
fi

info "Installing dependencies and building CrossData..."
cd "${APP_DIR}"
npm ci --no-audit --no-fund
npm run build
ok "Build complete."

# ---- 4. Write backend/.env ---------------------------------------------------

info "Writing ${ENV_FILE}..."
mkdir -p "${APP_DIR}/backend/data"

{
  echo "# Generated by cross-db/deploy.sh"
  echo "HOST=127.0.0.1"
  echo "PORT=${PORT}"
  echo "TRUST_PROXY=true"
  echo "AUTH_MODE=${AUTH_MODE}"
  if [[ "${AUTH_MODE}" == "sso" ]]; then
    echo "SSO_SECRET=${SSO_SECRET}"
  elif [[ "${AUTH_MODE}" == "password" ]]; then
    echo "ADMIN_USER=${ADMIN_USER}"
    echo "ADMIN_PASSWORD=${ADMIN_PASSWORD}"
  else
    echo "ALLOW_REMOTE=false"
  fi
  echo "ALLOWED_HOSTS=${DOMAIN},localhost,127.0.0.1"
  echo "CORS_ORIGINS="
  echo "DISABLED_ENGINES=${DISABLED_ENGINES}"
  echo "SESSION_IDLE_MS=${SESSION_IDLE_MS}"
  echo "APP_NAME=${APP_NAME}"
  if [[ -n "${RETURN_URL}" ]]; then
    echo "RETURN_URL=${RETURN_URL}"
  fi
  echo "ENCRYPTION_KEY=${ENCRYPTION_KEY}"
  echo "MAX_QUERY_TIMEOUT_MS=300000"
} > "${ENV_FILE}"

chown -R "${APP_USER}:${APP_USER}" "${APP_DIR}"
chmod 600 "${ENV_FILE}"
chmod 700 "${APP_DIR}/backend/data"
ok "Configuration written."

# ---- 5. Hardened systemd service ---------------------------------------------

info "Configuring systemd service (cross-db.service)..."
cat > /etc/systemd/system/cross-db.service <<EOF
[Unit]
Description=CrossData Universal Database Manager
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${APP_USER}
Group=${APP_USER}
WorkingDirectory=${APP_DIR}
Environment=NODE_ENV=production
ExecStart=$(command -v node) ${APP_DIR}/backend/dist/server.js
Restart=always
RestartSec=3
LimitNOFILE=65535
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=${APP_DIR}/backend/data

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable cross-db.service
systemctl restart cross-db.service

# ---- 5b. One-click updater service (callable safely from /api/admin/update) ---

cat > /usr/local/bin/cross-db-update <<EOF
#!/usr/bin/env bash
set -euo pipefail
exec >> /var/log/cross-db-update.log 2>&1
echo "[INFO] \$(date -Iseconds) Starting CrossData in-place update..."
curl -fsSL "https://raw.githubusercontent.com/novhun/cross-db-panel/${REPO_BRANCH}/deploy.sh" | bash
EOF
chmod 750 /usr/local/bin/cross-db-update

cat > /etc/systemd/system/cross-db-update.service <<'EOF'
[Unit]
Description=CrossData In-Place Self-Updater
After=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/bin/cross-db-update
EOF

cat > /etc/sudoers.d/cross-db-update <<EOF
${APP_USER} ALL=(root) NOPASSWD: /bin/systemctl start --no-block cross-db-update.service
EOF
chmod 440 /etc/sudoers.d/cross-db-update
systemctl daemon-reload

info "Waiting for CrossData API on 127.0.0.1:${PORT}..."
READY=false
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
    READY=true
    break
  fi
  sleep 1
done
[[ "${READY}" == true ]] || {
  journalctl -u cross-db -n 40 --no-pager >&2 || true
  die "CrossData failed to start. See logs above."
}
ok "CrossData API is healthy."

# ---- 6. Caddy reverse proxy + automatic HTTPS (with Wildcard support) --------

install_caddy() {
  local arch
  case "$(dpkg --print-architecture)" in
    amd64) arch="amd64" ;;
    arm64) arch="arm64" ;;
    *) die "Unsupported CPU architecture: $(dpkg --print-architecture)" ;;
  esac

  if ! id -u caddy >/dev/null 2>&1; then
    groupadd --system caddy || true
    useradd --system --gid caddy --create-home --home-dir /var/lib/caddy --shell /usr/sbin/nologin caddy
  fi

  local url="https://caddyserver.com/api/download?os=linux&arch=${arch}"
  if [[ "${IS_WILDCARD}" == true && -n "${CLOUDFLARE_API_TOKEN:-}" ]]; then
    url="${url}&p=github.com%2Fcaddy-dns%2Fcloudflare"
    info "Downloading Caddy with Cloudflare DNS-01 plugin (${arch})..."
  else
    info "Downloading Caddy (${arch})..."
  fi

  curl -fsSL "${url}" -o /usr/local/bin/caddy.tmp
  chmod 755 /usr/local/bin/caddy.tmp
  mv /usr/local/bin/caddy.tmp /usr/local/bin/caddy
  setcap 'cap_net_bind_service=+ep' /usr/local/bin/caddy || true

  mkdir -p /etc/caddy /var/lib/caddy
  chown -R caddy:caddy /var/lib/caddy

  cat > /etc/systemd/system/caddy.service <<'EOF'
[Unit]
Description=Caddy HTTPS Reverse Proxy
After=network.target network-online.target
Requires=network-online.target

[Service]
Type=notify
User=caddy
Group=caddy
EnvironmentFile=-/etc/caddy/cloudflare.env
ExecStart=/usr/local/bin/caddy run --environ --config /etc/caddy/Caddyfile
ExecReload=/usr/local/bin/caddy reload --config /etc/caddy/Caddyfile --force
TimeoutStopSec=5s
LimitNOFILE=1048576
AmbientCapabilities=CAP_NET_BIND_SERVICE

[Install]
WantedBy=multi-user.target
EOF
}

install_caddy

if [[ "${IS_WILDCARD}" == true && -n "${CLOUDFLARE_API_TOKEN:-}" ]]; then
  printf 'CLOUDFLARE_API_TOKEN=%s\n' "${CLOUDFLARE_API_TOKEN}" > /etc/caddy/cloudflare.env
  chown root:caddy /etc/caddy/cloudflare.env
  chmod 640 /etc/caddy/cloudflare.env

  cat > /etc/caddy/Caddyfile <<EOF
${DOMAIN} {
  tls {
    dns cloudflare {env.CLOUDFLARE_API_TOKEN}
  }
  encode zstd gzip
  reverse_proxy 127.0.0.1:${PORT} {
    flush_interval -1
  }
}
EOF
elif [[ "${IS_WILDCARD}" == true ]]; then
  rm -f /etc/caddy/cloudflare.env
  cat > /etc/caddy/Caddyfile <<EOF
{
  on_demand_tls {
    ask http://127.0.0.1:${PORT}/api/tls-check
  }
}

https://${DOMAIN} {
  tls {
    on_demand
  }
  encode zstd gzip
  reverse_proxy 127.0.0.1:${PORT} {
    flush_interval -1
  }
}
EOF
else
  rm -f /etc/caddy/cloudflare.env
  cat > /etc/caddy/Caddyfile <<EOF
${DOMAIN} {
  encode zstd gzip
  reverse_proxy 127.0.0.1:${PORT} {
    flush_interval -1
  }
}
EOF
fi

/usr/local/bin/caddy validate --config /etc/caddy/Caddyfile
systemctl daemon-reload
systemctl enable caddy.service
systemctl restart caddy.service
ok "Caddy HTTPS reverse proxy is running."

# ---- 7. Firewall (UFW) -------------------------------------------------------

info "Configuring UFW firewall (22, 80, 443)..."
ufw allow OpenSSH >/dev/null 2>&1 || ufw allow 22/tcp >/dev/null 2>&1
ufw allow 80/tcp >/dev/null 2>&1
ufw allow 443/tcp >/dev/null 2>&1
ufw --force enable >/dev/null 2>&1
ok "Firewall active (port ${PORT} is private to 127.0.0.1)."

# ---- 8. Print deployment summary ---------------------------------------------

PUBLIC_IP="$(curl -4 -fsS --max-time 5 https://api.ipify.org 2>/dev/null || hostname -I | awk '{print $1}')"
PRIVATE_IP="$(hostname -I | tr ' ' '\n' | grep -E '^10\.' | head -n 1 || true)"

echo
echo "========================================================================"
ok "CrossData deployed successfully!"
echo "========================================================================"
echo
echo "  Domain       : https://${DOMAIN}"
echo "  Auth mode    : ${AUTH_MODE}"
echo "  Public IP    : ${PUBLIC_IP:-unknown}"
if [[ -n "${PRIVATE_IP}" ]]; then
  echo "  Private VPC  : ${PRIVATE_IP}"
fi
echo
echo "1) DNS Record (Cloudflare / DNS provider):"
if [[ "${IS_WILDCARD}" == true ]]; then
  echo "   Type: A | Name: ${DOMAIN} | Value: ${PUBLIC_IP:-<YOUR_VPS_IP>} | Proxy: DNS Only (Grey Cloud)"
else
  echo "   Type: A | Name: ${DOMAIN} | Value: ${PUBLIC_IP:-<YOUR_VPS_IP>}"
fi
echo

if [[ "${AUTH_MODE}" == "sso" ]]; then
  STUDIO_TEMPLATE="https://${DOMAIN}"
  if [[ "${IS_WILDCARD}" == true ]]; then
    STUDIO_TEMPLATE="https://{slug}${DOMAIN#\*}"
  fi
  echo "2) Add these environment variables to Cross Cloud (Vercel):"
  echo "   CROSS_DB_STUDIO_URL=${STUDIO_TEMPLATE}"
  echo "   CROSS_DB_SHARED_SECRET=${SSO_SECRET}"
  if [[ -n "${PRIVATE_IP}" ]]; then
    echo "   CROSS_DB_STUDIO_IP=${PRIVATE_IP}"
    echo "   CROSS_DB_STUDIO_USE_PRIVATE=true"
  else
    echo "   CROSS_DB_STUDIO_IP=${PUBLIC_IP:-<YOUR_VPS_IP>}"
  fi
  echo
elif [[ "${AUTH_MODE}" == "password" ]]; then
  echo "2) Sign-in credentials:"
  echo "   URL      : https://${DOMAIN}"
  echo "   Username : ${ADMIN_USER}"
  echo "   Password : ${ADMIN_PASSWORD}"
  echo
fi

echo "3) Useful commands:"
echo "   Logs (App)   : journalctl -u cross-db -f"
echo "   Logs (HTTPS) : journalctl -u caddy -f"
echo "   Restart      : systemctl restart cross-db"
echo "   Update       : curl -fsSL https://raw.githubusercontent.com/novhun/cross-db-panel/main/deploy.sh | sudo bash"
echo "========================================================================"

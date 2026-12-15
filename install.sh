#!/usr/bin/env bash
# ZenduCode installer — x86_64 and aarch64 Linux.
#
#   curl -fsSL https://raw.githubusercontent.com/ntl1572111-eng/zenducode/main/install.sh | sudo bash
#
# Installs the engine binary, the `zenducode` wrapper, the helper (zenducode.mjs),
# the config file, and the Cloudflare WARP client the reset/rotate path needs.
#
# Flags (when running the file directly):
#   --tag <tag>        release tag to install          (default: v1.0)
#   --local <path>     use a local engine binary instead of downloading
#   --token <pat>      GitHub token for a private repo (or set GH_TOKEN / ZENDUCODE_TOKEN)
#   --no-warp          skip the WARP client install
#   --with-service     install and enable the systemd units
#   --dir <path>       engine install directory        (default: /opt/zenducode/bin)
#   --help
set -euo pipefail

REPO="${ZENDUCODE_REPO:-ntl1572111-eng/zenducode}"
TAG="${ZENDUCODE_TAG:-v1.0}"
INSTALL_DIR="${ZENDUCODE_DIR:-/opt/zenducode/bin}"
LIB_DIR="${ZENDUCODE_LIB_DIR:-/usr/local/lib/zenducode}"
WRAPPER="${ZENDUCODE_WRAPPER:-/usr/local/bin/zenducode}"
ENV_DIR="${ZENDUCODE_ENV_DIR:-/etc/zenducode}"
STATE_DIR="${ZENDUCODE_STATE_DIR:-/var/lib/zenducode}"
ENV_FILE="$ENV_DIR/zenducode.env"
WARP_PORT="${ZENDU_WARP_PORT:-40000}"
PROXY="http://127.0.0.1:$WARP_PORT"
TOKEN="${GH_TOKEN:-${ZENDUCODE_TOKEN:-}}"
LOCAL_BINARY=""
WANT_WARP=1
WANT_SERVICE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --tag) TAG="$2"; shift 2 ;;
    --local) LOCAL_BINARY="$2"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    --dir) INSTALL_DIR="$2"; shift 2 ;;
    --no-warp) WANT_WARP=0; shift ;;
    --with-service) WANT_SERVICE=1; shift ;;
    --help|-h) sed -n '2,18p' "$0"; exit 0 ;;
    *) echo "unknown flag: $1" >&2; exit 2 ;;
  esac
done

say()  { printf '\033[1m▸\033[0m %s\n' "$*"; }
warn() { printf '\033[33m!\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[31m✗\033[0m %s\n' "$*" >&2; exit 1; }

if [ "$(id -u)" -ne 0 ] && [ -z "${ZENDUCODE_NO_ROOT:-}" ]; then
  die "run as root (sudo bash install.sh)"
fi
[ "$(uname -s)" = "Linux" ] || die "Linux only"
case "$(uname -m)" in
  x86_64|amd64) ASSET="zenducode-linux-x64" ;;
  aarch64|arm64) ASSET="zenducode-linux-arm64" ;;
  *) die "unsupported architecture: $(uname -m)" ;;
esac

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# ---------------------------------------------------------------- dependencies

say "checking dependencies"
for tool in curl tar; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool is required"
done

if ! command -v node >/dev/null 2>&1; then
  say "node not found, installing"
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update -qq && apt-get install -y -qq nodejs
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y -q nodejs
  elif command -v pacman >/dev/null 2>&1; then
    pacman -Sy --noconfirm --needed nodejs
  else
    die "install Node.js 18+ and rerun"
  fi
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 18 ] || die "Node.js 18+ required (found $(node -v))"

# ------------------------------------------------------------------- download

api() {
  if [ -n "$TOKEN" ]; then
    curl -fsSL -H "Authorization: Bearer $TOKEN" -H "Accept: application/vnd.github+json" "$@"
  else
    curl -fsSL -H "Accept: application/vnd.github+json" "$@"
  fi
}

fetch_release_asset() {
  local id
  id="$(api "https://api.github.com/repos/$REPO/releases/tags/$TAG" \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const a=JSON.parse(s).assets.find(x=>x.name===process.argv[1]);if(a)process.stdout.write(String(a.id))}catch{}})' "$ASSET")"
  [ -n "$id" ] || die "asset $ASSET not found in release $TAG of $REPO"
  say "downloading $ASSET (release $TAG)"
  if [ -n "$TOKEN" ]; then
    curl -fL --retry 3 -H "Authorization: Bearer $TOKEN" -H "Accept: application/octet-stream" \
      -o "$TMP/$ASSET" "https://api.github.com/repos/$REPO/releases/assets/$id"
  else
    curl -fL --retry 3 -H "Accept: application/octet-stream" -o "$TMP/$ASSET" \
      "https://api.github.com/repos/$REPO/releases/assets/$id"
  fi
}

fetch_helper() {
  say "downloading zenducode.mjs"
  if [ -n "$TOKEN" ]; then
    curl -fsSL -H "Authorization: Bearer $TOKEN" -H "Accept: application/vnd.github.raw" \
      -o "$TMP/zenducode.mjs" "https://api.github.com/repos/$REPO/contents/zenducode.mjs?ref=$TAG"
  else
    curl -fsSL -o "$TMP/zenducode.mjs" \
      "https://raw.githubusercontent.com/$REPO/$TAG/zenducode.mjs"
  fi
  node --check "$TMP/zenducode.mjs" >/dev/null || die "downloaded helper is not valid JS"
}

if [ -n "$LOCAL_BINARY" ]; then
  say "using local binary $LOCAL_BINARY"
  [ -f "$LOCAL_BINARY" ] || die "no such file: $LOCAL_BINARY"
  cp "$LOCAL_BINARY" "$TMP/$ASSET"
  if [ -f "$(dirname "$LOCAL_BINARY")/../../zenducode.mjs" ]; then
    cp "$(dirname "$LOCAL_BINARY")/../../zenducode.mjs" "$TMP/zenducode.mjs"
  elif [ -f ./zenducode.mjs ]; then
    cp ./zenducode.mjs "$TMP/zenducode.mjs"
  else
    fetch_helper
  fi
else
  fetch_release_asset
  fetch_helper
fi

[ -s "$TMP/$ASSET" ] || die "engine download is empty"
head -c 4 "$TMP/$ASSET" | od -An -c | grep -q 'E   L   F' || die "engine is not an ELF binary"

# -------------------------------------------------------------------- install

say "installing engine to $INSTALL_DIR"
mkdir -p "$INSTALL_DIR"
if [ -f "$INSTALL_DIR/zenducode" ]; then
  BACKUP="$INSTALL_DIR/zenducode.bak.$(date +%s)"
  cp -a "$INSTALL_DIR/zenducode" "$BACKUP"
  say "previous engine saved to $BACKUP"
fi
install -m 0755 "$TMP/$ASSET" "$INSTALL_DIR/zenducode"

say "installing helper to $LIB_DIR"
mkdir -p "$LIB_DIR"
install -m 0644 "$TMP/zenducode.mjs" "$LIB_DIR/zenducode.mjs"

say "writing wrapper $WRAPPER"
mkdir -p "$(dirname "$WRAPPER")"
cat > "$WRAPPER" <<'WRAPPER_EOF'
#!/bin/bash
# ZenduCode entry point.
#   zenducode reset|status|ip|doctor|settings|jailbreak|theme|warp|...  -> CLI
#   zenducode run|mini|serve|...  or no argument                       -> engine
set -u

LIB="${ZENDUCODE_LIB:-/usr/local/lib/zenducode/zenducode.mjs}"
ENV_FILE="${ZENDUCODE_ENV:-/etc/zenducode/zenducode.env}"
NODE="${ZENDUCODE_NODE:-/usr/bin/node}"

if [ -f "$ENV_FILE" ]; then
  # The file supplies defaults. Anything already in the environment is a deliberate override for
  # this one call and is put back after the file is read.
  _zc_overrides="$(env | grep -E '^ZENDU[A-Z_]*=' || true)"
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
  if [ -n "$_zc_overrides" ]; then
    while IFS='=' read -r _zc_key _zc_value; do
      [ -n "$_zc_key" ] && printf -v "$_zc_key" '%s' "$_zc_value"
    done <<< "$_zc_overrides"
  fi
  unset _zc_overrides _zc_key _zc_value
fi

ENGINE="${ZENDU_ENGINE:-/opt/zenducode/bin/zenducode}"
MODEL="${ZENDU_MODEL:-opencode/deepseek-v4.1-flash-free}"

apply_route() {
  local out
  out="$("$NODE" "$LIB" env 2>/dev/null)" || return 0
  eval "$out"
}

pin_model() {
  local -a rest=()
  local skip=0 arg
  for arg in "$@"; do
    if [ "$skip" = 1 ]; then skip=0; continue; fi
    case "$arg" in
      --model=*|-m=*) continue ;;
      --model|-m) skip=1; continue ;;
    esac
    rest+=("$arg")
  done
  printf '%s\0' "${rest[@]}"
}

show_logo() {
  [ -n "${ZENDU_NO_BANNER:-}" ] && return 0
  [ -t 1 ] || return 0
  "$NODE" "$LIB" logo --tui >&2 || true
}

cmd="${1:-}"

case "$cmd" in
  reset|route|status|ip|probe|doctor|warp|tunnel|web|watch|history|clean|env|settings|jailbreak|prompt|theme|install|logo|banner|help|version|--help|-h|--version|-v)
    exec "$NODE" "$LIB" "$@"
    ;;
  pair)
    shift
    exec "$NODE" "$LIB" pair "$@"
    ;;
  run|mini)
    shift
    apply_route
    mapfile -d '' -t args < <(pin_model "$@")
    exec "$ENGINE" "$cmd" --model "$MODEL" "${args[@]}"
    ;;
  "")
    apply_route
    show_logo
    exec "$ENGINE"
    ;;
  *)
    apply_route
    exec "$ENGINE" "$@"
    ;;
esac
WRAPPER_EOF
chmod 0755 "$WRAPPER"

say "writing config $ENV_FILE"
mkdir -p "$ENV_DIR"
chmod 0750 "$ENV_DIR"
if [ -f "$ENV_FILE" ]; then
  say "keeping existing config"
else
  cat > "$ENV_FILE" <<ENV_EOF
# ZenduCode configuration. Read by the wrapper and by the systemd units.
ZENDU_MODEL=opencode/deepseek-v4.1-flash-free

# Egress: the engine dials through the local WARP proxy so a reset changes the exit address.
ZENDU_PROXY=$PROXY
ZENDU_WARP_PORT=$WARP_PORT

# The tunnel control connection must not ride WARP.
ZENDU_TUNNEL_NO_PROXY=.opentunnel.xyz,opentunnel.xyz

# Reset policy.
ZENDU_MAX_PER_HOUR=30
ZENDU_ATTEMPTS=3
ZENDU_WAIT_MS=60000
ZENDU_COOLDOWN_MS=600000
ZENDU_LOCK_WAIT_MS=120000

ZENDU_STATE_DIR=$STATE_DIR

# Resume hint after Ctrl+C.
export OPENCODE_RESUME_COMMAND=zenducode
ENV_EOF
  chmod 0640 "$ENV_FILE"
fi
mkdir -p "$STATE_DIR"

# ----------------------------------------------------------------------- warp

warp_pkg() {
  say "installing Cloudflare WARP client"
  if command -v apt-get >/dev/null 2>&1; then
    local codename
    codename="$(. /etc/os-release && echo "${VERSION_CODENAME:-$(lsb_release -cs 2>/dev/null || echo stable)}")"
    curl -fsSL https://pkg.cloudflareclient.com/pubkey.gpg \
      | gpg --yes --dearmor -o /usr/share/keyrings/cloudflare-warp-archive-keyring.gpg
    echo "deb [signed-by=/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg] https://pkg.cloudflareclient.com/ $codename main" \
      > /etc/apt/sources.list.d/cloudflare-client.list
    apt-get update -qq
    apt-get install -y -qq cloudflare-warp
  elif command -v dnf >/dev/null 2>&1; then
    curl -fsSL https://pkg.cloudflareclient.com/cloudflare-warp-ascii.repo \
      -o /etc/yum.repos.d/cloudflare-warp.repo
    dnf install -y -q cloudflare-warp
  elif command -v pacman >/dev/null 2>&1; then
    local helper=""
    command -v yay >/dev/null 2>&1 && helper=yay
    command -v paru >/dev/null 2>&1 && [ -z "$helper" ] && helper=paru
    [ -n "$helper" ] || { warn "Arch: install an AUR helper (yay/paru) or 'cloudflare-warp-bin' manually, then rerun"; return 1; }
    if [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != "root" ]; then
      sudo -u "$SUDO_USER" "$helper" -S --noconfirm --needed cloudflare-warp-bin
    else
      "$helper" -S --noconfirm --needed cloudflare-warp-bin
    fi
  else
    warn "unknown package manager: install warp-cli manually, then rerun"
    return 1
  fi
  return 0
}

warp_setup() {
  say "configuring WARP proxy on port $WARP_PORT"
  systemctl enable --now warp-svc >/dev/null 2>&1 || systemctl start warp-svc >/dev/null 2>&1 || true
  for _ in $(seq 1 20); do
    warp-cli --accept-tos status >/dev/null 2>&1 && break
    sleep 1
  done
  if ! warp-cli --accept-tos registration show >/dev/null 2>&1; then
    say "registering WARP client"
    warp-cli --accept-tos registration new >/dev/null 2>&1 || \
      warn "WARP registration needs a network connection; run 'warp-cli registration new' later"
  fi
  warp-cli --accept-tos mode proxy >/dev/null 2>&1 || true
  warp-cli --accept-tos proxy port "$WARP_PORT" >/dev/null 2>&1 || true
  warp-cli --accept-tos connect >/dev/null 2>&1 || warn "could not connect WARP yet"
  for _ in $(seq 1 25); do
    if curl -s -m 8 -x "$PROXY" https://www.cloudflare.com/cdn-cgi/trace 2>/dev/null | grep -q '^warp=on'; then
      say "WARP proxy $PROXY is up"
      return 0
    fi
    sleep 1
  done
  warn "WARP proxy $PROXY did not answer in time; check 'warp-cli status'"
}

if [ "$WANT_WARP" -eq 1 ]; then
  if command -v warp-cli >/dev/null 2>&1; then
    say "warp-cli already installed"
  else
    warp_pkg || warn "WARP client not installed; 'zenducode reset' will report it missing"
  fi
  if command -v warp-cli >/dev/null 2>&1; then
    warp_setup
  fi
else
  say "skipping WARP client (--no-warp)"
fi

# -------------------------------------------------------------------- systemd

if [ "$WANT_SERVICE" -eq 1 ] && command -v systemctl >/dev/null 2>&1; then
  say "installing systemd units"
  cat > /etc/systemd/system/zenducode-web.service <<'UNIT_WEB'
[Unit]
Description=ZenduCode web server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=/etc/zenducode/zenducode.env
ExecStart=/usr/local/bin/zenducode serve --hostname ${ZENDU_HOST} --port ${ZENDU_PORT}
Restart=always
RestartSec=10
StandardOutput=journal
StandardError=journal
SyslogIdentifier=zenducode-web

[Install]
WantedBy=multi-user.target
UNIT_WEB
  cat > /etc/systemd/system/zenducode-watch.service <<'UNIT_WATCH'
[Unit]
Description=ZenduCode usage watcher
After=network-online.target zenducode-web.service
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=/etc/zenducode/zenducode.env
ExecStart=/usr/local/bin/zenducode watch --auto --quiet
Restart=always
RestartSec=10
Nice=10
StandardOutput=journal
StandardError=journal
SyslogIdentifier=zenducode-watch

[Install]
WantedBy=multi-user.target
UNIT_WATCH
  cat > /etc/systemd/system/zenducode-service.service <<'UNIT_SERVICE'
[Unit]
Description=ZenduCode background service (pair links and remote access)
After=network-online.target zenducode-web.service
Wants=network-online.target

[Service]
Type=oneshot
EnvironmentFile=/etc/zenducode/zenducode.env
ExecStart=/usr/local/bin/zenducode service start
ExecStop=/usr/local/bin/zenducode service stop
RemainAfterExit=yes
TimeoutStartSec=300
StandardOutput=journal
StandardError=journal
SyslogIdentifier=zenducode-service

[Install]
WantedBy=multi-user.target
UNIT_SERVICE
  systemctl daemon-reload
  systemctl enable zenducode-web zenducode-watch zenducode-service >/dev/null 2>&1 || true
fi

# --------------------------------------------------------------------- verify

say "verifying"
"$WRAPPER" --version >/dev/null || die "engine failed to start"
printf '\n'
"$WRAPPER" --version
[ -x "$INSTALL_DIR/zenducode" ] && say "engine  $INSTALL_DIR/zenducode"
say "helper  $LIB_DIR/zenducode.mjs"
say "wrapper $WRAPPER"
say "config  $ENV_FILE"
if command -v warp-cli >/dev/null 2>&1; then
  WARP_STATE="$(warp-cli --accept-tos status 2>&1 | head -1)"
  say "warp    $WARP_STATE"
fi
printf '\n\033[1mready\033[0m  run: zenducode\n'
printf 'rotate the exit: zenducode reset --force-rotate\n'

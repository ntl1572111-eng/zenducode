#!/usr/bin/env bash
# ZenduCode installer -- x86_64 and aarch64 Linux. No root needed.
#
#   curl -fsSL https://raw.githubusercontent.com/ntl1572111-eng/zenducode/main/install.sh | bash
#
# Installs the engine binary, the `zenducode` wrapper, the helpers (zenducode.mjs and
# zenducode-api.mjs), the config file, and warms the rootless exit router. Runs entirely as the
# current user: everything lands under ~/.local and ~/.config. The rootless router uses a
# userspace WARP client (usque) downloaded into the user state dir on first run, so no system
# packages, no kernel modules, no sudo.
#
# Flags (when running the file directly):
#   --tag <tag>          release tag with the engine assets     (default: v1.1)
#   --ref <git-ref>      git ref for the helper scripts         (default: main)
#   --local <path>       use a local engine binary instead of downloading
#   --token <pat>        GitHub token for a private repo (or set GH_TOKEN / ZENDUCODE_TOKEN)
#   --dir <path>         engine install directory
#   --lib-dir <path>     helper install directory
#   --wrapper <path>     wrapper path
#   --env-dir <path>     config directory
#   --state-dir <path>   state directory (router state, usque, logs)
#   --with-service       install/enable systemd units (root only)
#   --with-warp-cli      legacy backend: install the system Cloudflare WARP client (root only)
#   --no-warm            skip warming the rootless router at the end
#   --help
set -euo pipefail

REPO="${ZENDUCODE_REPO:-ntl1572111-eng/zenducode}"
TAG="${ZENDUCODE_TAG:-v1.1}"
REF="${ZENDUCODE_REF:-main}"
TOKEN="${GH_TOKEN:-${ZENDUCODE_TOKEN:-}}"
LOCAL_BINARY=""
WANT_SERVICE=0
WANT_WARP_CLI=0
WANT_WARM=1

while [ $# -gt 0 ]; do
  case "$1" in
    --tag) TAG="$2"; shift 2 ;;
    --ref) REF="$2"; shift 2 ;;
    --local) LOCAL_BINARY="$2"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    --dir) INSTALL_DIR="$2"; shift 2 ;;
    --lib-dir) LIB_DIR="$2"; shift 2 ;;
    --wrapper) WRAPPER="$2"; shift 2 ;;
    --env-dir) ENV_DIR="$2"; shift 2 ;;
    --state-dir) STATE_DIR="$2"; shift 2 ;;
    --with-service) WANT_SERVICE=1; shift ;;
    --with-warp-cli) WANT_WARP_CLI=1; shift ;;
    --no-warm) WANT_WARM=0; shift ;;
    --help|-h) sed -n '2,24p' "$0"; exit 0 ;;
    *) echo "unknown flag: $1" >&2; exit 2 ;;
  esac
done

say()  { printf '\033[1m>>\033[0m %s\n' "$*"; }
warn() { printf '\033[33m!!\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[31mxx\033[0m %s\n' "$*" >&2; exit 1; }

[ "$(uname -s)" = "Linux" ] || die "Linux only"
case "$(uname -m)" in
  x86_64|amd64) ASSET="zenducode-linux-x64"; NODE_ARCH="x64" ;;
  aarch64|arm64) ASSET="zenducode-linux-arm64"; NODE_ARCH="arm64" ;;
  *) die "unsupported architecture: $(uname -m)" ;;
esac

IS_ROOT=0
[ "$(id -u)" -eq 0 ] && IS_ROOT=1

XDG_CONFIG="${XDG_CONFIG_HOME:-$HOME/.config}"
XDG_STATE="${XDG_STATE_HOME:-$HOME/.local/state}"
if [ "$IS_ROOT" -eq 1 ]; then
  : "${INSTALL_DIR:=${ZENDUCODE_DIR:-/opt/zenducode/bin}}"
  : "${LIB_DIR:=${ZENDUCODE_LIB_DIR:-/usr/local/lib/zenducode}}"
  : "${WRAPPER:=${ZENDUCODE_WRAPPER:-/usr/local/bin/zenducode}}"
  : "${ENV_DIR:=${ZENDUCODE_ENV_DIR:-/etc/zenducode}}"
  : "${STATE_DIR:=${ZENDUCODE_STATE_DIR:-/var/lib/zenducode}}"
else
  : "${INSTALL_DIR:=${ZENDUCODE_DIR:-$HOME/.local/lib/zenducode/bin}}"
  : "${LIB_DIR:=${ZENDUCODE_LIB_DIR:-$HOME/.local/lib/zenducode}}"
  : "${WRAPPER:=${ZENDUCODE_WRAPPER:-$HOME/.local/bin/zenducode}}"
  : "${ENV_DIR:=${ZENDUCODE_ENV_DIR:-$XDG_CONFIG/zenducode}}"
  : "${STATE_DIR:=${ZENDUCODE_STATE_DIR:-$XDG_STATE/zenducode}}"
fi
ENV_FILE="$ENV_DIR/zenducode.env"
WARP_PORT="${ZENDU_WARP_PORT:-40000}"
PROXY="http://127.0.0.1:$WARP_PORT"

# ---------------------------------------------------------------- dependencies

say "checking dependencies"
for tool in curl tar; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool is required"
done

node_ok() {
  command -v node >/dev/null 2>&1 || return 1
  local major
  major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  [ "${major:-0}" -ge 18 ]
}

NODE_BIN=""
if node_ok; then
  NODE_BIN="$(command -v node)"
else
  say "node 18+ not found, installing a user-local copy"
  NODE_VER="v22.14.0"
  mkdir -p "$LIB_DIR/node/bin"
  NODE_URL="https://nodejs.org/dist/$NODE_VER/node-$NODE_VER-linux-$NODE_ARCH.tar.gz"
  curl -fL --retry 3 -o "$LIB_DIR/node/node.tar.gz" "$NODE_URL" || die "could not download Node.js; install Node.js 18+ and rerun"
  tar -xzf "$LIB_DIR/node/node.tar.gz" -C "$LIB_DIR/node" --strip-components=1 || die "could not extract Node.js"
  rm -f "$LIB_DIR/node/node.tar.gz"
  NODE_BIN="$LIB_DIR/node/bin/node"
  "$NODE_BIN" -v >/dev/null 2>&1 || die "user-local Node.js did not run"
fi
say "node $( "$NODE_BIN" -v ) at $NODE_BIN"

if [ "$WANT_SERVICE" -eq 1 ] && [ "$IS_ROOT" -ne 1 ]; then
  die "--with-service needs root; omit it for the rootless install"
fi
if [ "$WANT_WARP_CLI" -eq 1 ] && [ "$IS_ROOT" -ne 1 ]; then
  die "--with-warp-cli needs root (legacy backend); omit it for the rootless router"
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# ------------------------------------------------------------------- download

api() {
  if [ -n "$TOKEN" ]; then
    curl -fsSL -H "Authorization: Bearer $TOKEN" -H "Accept: application/vnd.github+json" "$@"
  else
    curl -fsSL -H "Accept: application/vnd.github+json" "$@"
  fi
}

fetch_release_asset() {
  local id=""
  id="$(api "https://api.github.com/repos/$REPO/releases/tags/$TAG" 2>/dev/null \
    | "$NODE_BIN" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const a=JSON.parse(s).assets.find(x=>x.name===process.argv[1]);if(a)process.stdout.write(String(a.id))}catch{}})' "$ASSET" || true)"
  say "downloading $ASSET (release $TAG)"
  if [ -n "$id" ]; then
    if [ -n "$TOKEN" ]; then
      curl -fL --retry 3 -H "Authorization: Bearer $TOKEN" -H "Accept: application/octet-stream" \
        -o "$TMP/$ASSET" "https://api.github.com/repos/$REPO/releases/assets/$id"
    else
      curl -fL --retry 3 -H "Accept: application/octet-stream" -o "$TMP/$ASSET" \
        "https://api.github.com/repos/$REPO/releases/assets/$id"
    fi
  else
    local url="https://github.com/$REPO/releases/download/$TAG/$ASSET"
    if [ -n "$TOKEN" ]; then
      curl -fL --retry 3 -H "Authorization: Bearer $TOKEN" -o "$TMP/$ASSET" "$url"
    else
      curl -fL --retry 3 -o "$TMP/$ASSET" "$url"
    fi
  fi
}

fetch_helper() {
  local name="$1"
  say "downloading $name"
  if [ -n "$TOKEN" ]; then
    curl -fsSL -H "Authorization: Bearer $TOKEN" -H "Accept: application/vnd.github.raw" \
      -o "$TMP/$name" "https://api.github.com/repos/$REPO/contents/$name?ref=$REF"
  else
    curl -fsSL -o "$TMP/$name" "https://raw.githubusercontent.com/$REPO/$REF/$name"
  fi
  "$NODE_BIN" --check "$TMP/$name" >/dev/null || die "downloaded $name is not valid JS"
}

local_helper() {
  local name="$1"
  for cand in \
    "$(dirname "$LOCAL_BINARY")/../../$name" \
    "$(dirname "$LOCAL_BINARY")/../$name" \
    "$(dirname "$LOCAL_BINARY")/$name" \
    "./$name" \
    "$(dirname "$0")/$name"; do
    if [ -f "$cand" ]; then
      cp "$cand" "$TMP/$name"
      return 0
    fi
  done
  return 1
}

if [ -n "$LOCAL_BINARY" ]; then
  say "using local binary $LOCAL_BINARY"
  [ -f "$LOCAL_BINARY" ] || die "no such file: $LOCAL_BINARY"
  cp "$LOCAL_BINARY" "$TMP/$ASSET"
else
  fetch_release_asset
fi

[ -s "$TMP/$ASSET" ] || die "engine download is empty"
head -c 4 "$TMP/$ASSET" | od -An -c | grep -q 'E   L   F' || die "engine is not an ELF binary"

for helper in zenducode.mjs zenducode-api.mjs; do
  if [ -n "$LOCAL_BINARY" ] && local_helper "$helper"; then
    "$NODE_BIN" --check "$TMP/$helper" >/dev/null || die "local $helper is not valid JS"
  else
    fetch_helper "$helper"
  fi
done

# -------------------------------------------------------------------- install

say "installing engine to $INSTALL_DIR"
mkdir -p "$INSTALL_DIR"
if [ -f "$INSTALL_DIR/zenducode" ]; then
  BACKUP="$INSTALL_DIR/zenducode.bak.$(date +%s)"
  cp -a "$INSTALL_DIR/zenducode" "$BACKUP"
  say "previous engine saved to $BACKUP"
fi
install -m 0755 "$TMP/$ASSET" "$INSTALL_DIR/zenducode"

say "installing helpers to $LIB_DIR"
mkdir -p "$LIB_DIR"
install -m 0644 "$TMP/zenducode.mjs" "$LIB_DIR/zenducode.mjs"
install -m 0644 "$TMP/zenducode-api.mjs" "$LIB_DIR/zenducode-api.mjs"

say "writing wrapper $WRAPPER"
mkdir -p "$(dirname "$WRAPPER")"
cat > "$TMP/wrapper" <<'WRAPPER_EOF'
#!/usr/bin/env bash
# ZenduCode entry point. Rootless: lives in ~/.local/bin, state in ~/.local/state/zenducode.
#   zenducode reset|route|route-ensure|route-stop|status|ip|doctor|api|settings|...  -> CLI helper
#   zenducode run|mini|serve|...  or no argument                                     -> engine
set -u

LIB="${ZENDUCODE_LIB:-@LIB@}"
ENV_FILE="${ZENDUCODE_ENV:-@ENV_FILE@}"
NODE="${ZENDUCODE_NODE:-@NODE@}"
[ -x "$NODE" ] || NODE="$(command -v node 2>/dev/null || echo node)"
ENGINE="${ZENDU_ENGINE:-@ENGINE@}"
MODEL="${ZENDU_MODEL:-opencode/deepseek-v4.1-flash-free}"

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

export ZENDUCODE_ENV="$ENV_FILE"
WRAPPER_SELF="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
export ZENDU_ROUTE_CMD="${ZENDU_ROUTE_CMD:-$WRAPPER_SELF}"
export ZENDUCODE_NODE="${ZENDUCODE_NODE:-$NODE}"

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

sync_prompt() {
  "$NODE" "$LIB" jailbreak sync --quiet >/dev/null 2>&1 || true
}

cmd="${1:-}"

case "$cmd" in
  reset|route|route-ensure|ensure-route|route-stop|route-serve|api|status|ip|probe|doctor|warp|tunnel|web|watch|history|clean|env|settings|jailbreak|prompt|theme|install|logo|banner|help|version|--help|-h|--version|-v|service)
    exec "$NODE" "$LIB" "$@"
    ;;
  pair)
    shift
    exec "$NODE" "$LIB" pair "$@"
    ;;
  run|mini)
    shift
    sync_prompt
    apply_route
    mapfile -d '' -t args < <(pin_model "$@")
    exec "$ENGINE" "$cmd" --model "$MODEL" "${args[@]}"
    ;;
  "")
    sync_prompt
    apply_route
    show_logo
    exec "$ENGINE"
    ;;
  *)
    sync_prompt
    apply_route
    exec "$ENGINE" "$@"
    ;;
esac
WRAPPER_EOF
sed -e "s|@LIB@|$LIB_DIR/zenducode.mjs|g" \
    -e "s|@ENV_FILE@|$ENV_FILE|g" \
    -e "s|@NODE@|$NODE_BIN|g" \
    -e "s|@ENGINE@|$INSTALL_DIR/zenducode|g" \
    "$TMP/wrapper" > "$WRAPPER"
chmod 0755 "$WRAPPER"

say "writing config $ENV_FILE"
mkdir -p "$ENV_DIR"
chmod 0700 "$ENV_DIR" 2>/dev/null || true
if [ -f "$ENV_FILE" ]; then
  say "keeping existing config"
else
  cat > "$ENV_FILE" <<ENV_EOF
# ZenduCode configuration. Read by the wrapper and by any units you create.
ZENDU_MODEL=opencode/deepseek-v4.1-flash-free

# Egress: rootless userspace router on loopback (no root, no system packages).
# The router keeps a FIFO queue of pre-warmed clean exits; ZENDU_QUEUE_SIZE is how many stand
# ready beyond the active one. ZENDU_QUEUE_PROBE=1 additionally spends a 1-token request to
# verify quota per new exit (off by default: fresh identities are checked via trace + spent set).
ZENDU_PROXY=$PROXY
ZENDU_WARP_PORT=$WARP_PORT
ZENDU_ROUTE_BACKEND=rootless
ZENDU_QUEUE_SIZE=4
ZENDU_QUEUE_CONCURRENCY=3
ZENDU_QUEUE_PROBE=0
ZENDU_QUEUE_WAIT_MS=600000

# The tunnel control connection must not ride the exit router.
ZENDU_TUNNEL_NO_PROXY=.opentunnel.xyz,opentunnel.xyz

# Reset policy.
ZENDU_MAX_PER_HOUR=30
ZENDU_ATTEMPTS=3
ZENDU_WAIT_MS=60000
ZENDU_COOLDOWN_MS=600000
ZENDU_LOCK_WAIT_MS=120000

ZENDU_STATE_DIR=$STATE_DIR

# API server (OpenAI + Anthropic / Claude Code compatible), rootless.
ZENDU_API_HOST=127.0.0.1
ZENDU_API_PORT=4000

# Resume hint after Ctrl+C.
export OPENCODE_RESUME_COMMAND=zenducode
ENV_EOF
  chmod 0600 "$ENV_FILE"
fi
mkdir -p "$STATE_DIR" "$(dirname "$WRAPPER")"

say "installing prompts and slash commands"
"$WRAPPER" install --force || warn "could not write prompts; run: zenducode install"

# ------------------------------------------------------- optional legacy warp

warp_pkg() {
  say "installing Cloudflare WARP client (legacy backend)"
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

if [ "$WANT_WARP_CLI" -eq 1 ]; then
  if ! command -v warp-cli >/dev/null 2>&1; then
    warp_pkg || warn "WARP client not installed"
  fi
  command -v warp-cli >/dev/null 2>&1 && warp_setup
  if ! grep -q '^ZENDU_ROUTE_BACKEND=' "$ENV_FILE" 2>/dev/null; then
    echo "ZENDU_ROUTE_BACKEND=warp-cli" >> "$ENV_FILE"
  else
    sed -i 's/^ZENDU_ROUTE_BACKEND=.*/ZENDU_ROUTE_BACKEND=warp-cli/' "$ENV_FILE"
  fi
fi

# -------------------------------------------------------------------- systemd

if [ "$WANT_SERVICE" -eq 1 ] && command -v systemctl >/dev/null 2>&1; then
  say "installing systemd units"
  cat > /etc/systemd/system/zenducode-router.service <<UNIT_ROUTER
[Unit]
Description=ZenduCode rootless exit router
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=$ENV_FILE
ExecStart=$WRAPPER route-serve
Restart=always
RestartSec=5
StandardOutput=journal
StandardError=journal
SyslogIdentifier=zenducode-router

[Install]
WantedBy=multi-user.target
UNIT_ROUTER
  cat > /etc/systemd/system/zenducode-api.service <<UNIT_API
[Unit]
Description=ZenduCode OpenAI + Anthropic compatible API
After=network-online.target zenducode-router.service
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=$ENV_FILE
ExecStart=$WRAPPER api
Restart=always
RestartSec=10
StandardOutput=journal
StandardError=journal
SyslogIdentifier=zenducode-api

[Install]
WantedBy=multi-user.target
UNIT_API
  cat > /etc/systemd/system/zenducode-web.service <<UNIT_WEB
[Unit]
Description=ZenduCode web server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=$ENV_FILE
ExecStart=$WRAPPER serve --hostname \${ZENDU_HOST} --port \${ZENDU_PORT}
Restart=always
RestartSec=10
StandardOutput=journal
StandardError=journal
SyslogIdentifier=zenducode-web

[Install]
WantedBy=multi-user.target
UNIT_WEB
  cat > /etc/systemd/system/zenducode-watch.service <<UNIT_WATCH
[Unit]
Description=ZenduCode usage watcher
After=network-online.target zenducode-web.service
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=$ENV_FILE
ExecStart=$WRAPPER watch --auto --quiet
Restart=always
RestartSec=10
Nice=10
StandardOutput=journal
StandardError=journal
SyslogIdentifier=zenducode-watch

[Install]
WantedBy=multi-user.target
UNIT_WATCH
  cat > /etc/systemd/system/zenducode-service.service <<UNIT_SERVICE
[Unit]
Description=ZenduCode background service (pair links and remote access)
After=network-online.target zenducode-web.service
Wants=network-online.target

[Service]
Type=oneshot
EnvironmentFile=$ENV_FILE
ExecStart=$WRAPPER service start
ExecStop=$WRAPPER service stop
RemainAfterExit=yes
TimeoutStartSec=300
StandardOutput=journal
StandardError=journal
SyslogIdentifier=zenducode-service

[Install]
WantedBy=multi-user.target
UNIT_SERVICE
  systemctl daemon-reload
  systemctl enable zenducode-router zenducode-api zenducode-web zenducode-watch zenducode-service >/dev/null 2>&1 || true
fi

# --------------------------------------------------------------------- warm

if [ "$WANT_WARM" -eq 1 ]; then
  say "warming rootless exit router (downloads usque into $STATE_DIR/bin on first run)"
  "$WRAPPER" route-ensure || warn "router warm-up failed (offline?); it will start on first use: zenducode route-ensure"
fi

# --------------------------------------------------------------------- verify

say "verifying"
"$WRAPPER" --version >/dev/null || die "engine failed to start"
printf '\n'
"$WRAPPER" --version
[ -x "$INSTALL_DIR/zenducode" ] && say "engine  $INSTALL_DIR/zenducode"
say "helper  $LIB_DIR/zenducode.mjs"
say "api     $LIB_DIR/zenducode-api.mjs"
say "wrapper $WRAPPER"
say "config  $ENV_FILE"
say "state   $STATE_DIR"

WRAP_DIR="$(dirname "$WRAPPER")"
case ":$PATH:" in
  *":$WRAP_DIR:"*) ;;
  *) warn "add $WRAP_DIR to PATH:  export PATH=\"$WRAP_DIR:\$PATH\"" ;;
esac

printf '\n\033[1mready\033[0m  run: zenducode\n'
printf 'api server:     zenducode api --port 4000\n'
printf 'rotate the exit: zenducode reset --force-rotate\n'

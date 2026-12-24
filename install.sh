#!/usr/bin/env bash
# ZenduCode installer -- x86_64 and aarch64 Linux. No root needed.
#
#   curl -fsSL https://raw.githubusercontent.com/ntl1572111-eng/zenducode/main/install.sh | bash
#
# Installs the single self-contained engine executable (it embeds the route router, the API
# server and the host helpers), the `zenducode` wrapper, the config file, and warms the rootless
# exit router. Runs entirely as the current user: everything lands under ~/.local and ~/.config.
# The rootless router uses a userspace WARP client (usque) downloaded into the user state dir on
# first run, so no system packages, no kernel modules, no Node.js, no sudo.
#
# Flags (when running the file directly):
#   --tag <tag>          release tag with the engine assets     (default: v1.2)
#   --local <path>       use a local engine binary instead of downloading
#   --token <pat>        GitHub token for a private repo (or set GH_TOKEN / ZENDUCODE_TOKEN)
#   --dir <path>         engine install directory
#   --wrapper <path>     wrapper path
#   --env-dir <path>     config directory
#   --state-dir <path>   state directory (router state, usque, logs)
#   --with-service       install/enable systemd units (root only)
#   --with-warp-cli      legacy backend: install the system Cloudflare WARP client (root only)
#   --no-warm            skip warming the rootless router at the end
#   --help
set -euo pipefail

REPO="${ZENDUCODE_REPO:-ntl1572111-eng/zenducode}"
TAG="${ZENDUCODE_TAG:-v1.2}"
TOKEN="${GH_TOKEN:-${ZENDUCODE_TOKEN:-}}"
LOCAL_BINARY=""
WANT_SERVICE=0
WANT_WARP_CLI=0
WANT_WARM=1

while [ $# -gt 0 ]; do
  case "$1" in
    --tag) TAG="$2"; shift 2 ;;
    --local) LOCAL_BINARY="$2"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    --dir) INSTALL_DIR="$2"; shift 2 ;;
    --wrapper) WRAPPER="$2"; shift 2 ;;
    --env-dir) ENV_DIR="$2"; shift 2 ;;
    --state-dir) STATE_DIR="$2"; shift 2 ;;
    --with-service) WANT_SERVICE=1; shift ;;
    --with-warp-cli) WANT_WARP_CLI=1; shift ;;
    --no-warm) WANT_WARM=0; shift ;;
    --help|-h)
      awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "${BASH_SOURCE[0]:-$0}"
      exit 0
      ;;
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
  : "${WRAPPER:=${ZENDUCODE_WRAPPER:-/usr/local/bin/zenducode}}"
  : "${ENV_DIR:=${ZENDUCODE_ENV_DIR:-/etc/zenducode}}"
  : "${STATE_DIR:=${ZENDUCODE_STATE_DIR:-/var/lib/zenducode}}"
else
  : "${INSTALL_DIR:=${ZENDUCODE_DIR:-$HOME/.local/lib/zenducode/bin}}"
  : "${WRAPPER:=${ZENDUCODE_WRAPPER:-$HOME/.local/bin/zenducode}}"
  : "${ENV_DIR:=${ZENDUCODE_ENV_DIR:-$XDG_CONFIG/zenducode}}"
  : "${STATE_DIR:=${ZENDUCODE_STATE_DIR:-$XDG_STATE/zenducode}}"
fi
ENV_FILE="$ENV_DIR/zenducode.env"
WARP_PORT="${ZENDU_WARP_PORT:-40000}"
PROXY="http://127.0.0.1:$WARP_PORT"

# ---------------------------------------------------------------- dependencies

say "checking dependencies"
for tool in curl tar awk; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool is required"
done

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
    | awk -v name="$ASSET" '
        /"id"[[:space:]]*:/ {
          line = $0
          sub(/.*"id"[[:space:]]*:[[:space:]]*/, "", line)
          sub(/[^0-9].*/, "", line)
          if (line != "") last = line
        }
        /"name"[[:space:]]*:/ && !found && index($0, "\"" name "\"") { found = 1; hit = last }
        END { if (found) print hit }
      ' || true)"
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

if [ -n "$LOCAL_BINARY" ]; then
  say "using local binary $LOCAL_BINARY"
  [ -f "$LOCAL_BINARY" ] || die "no such file: $LOCAL_BINARY"
  cp "$LOCAL_BINARY" "$TMP/$ASSET"
else
  fetch_release_asset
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

say "writing wrapper $WRAPPER"
mkdir -p "$(dirname "$WRAPPER")"
cat > "$TMP/wrapper" <<'WRAPPER_EOF'
#!/usr/bin/env bash
# ZenduCode entry point. One self-contained executable: engine, route router, API server and
# host helpers are all inside it. Rootless: lives in ~/.local/bin, state in ~/.local/state/zenducode.
set -u

ENV_FILE="${ZENDUCODE_ENV:-@ENV_FILE@}"
ENGINE="${ZENDU_ENGINE:-@ENGINE@}"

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
exec "$ENGINE" "$@"
WRAPPER_EOF
sed -e "s|@ENV_FILE@|$ENV_FILE|g" \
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
# ready beyond the active one. ZENDU_QUEUE_PROBE=1 (the default) spends a 1-token request to
# verify quota per new exit before it enters the queue; 0 skips the probe.
ZENDU_PROXY=$PROXY
ZENDU_WARP_PORT=$WARP_PORT
ZENDU_ROUTE_BACKEND=rootless
ZENDU_QUEUE_SIZE=4
ZENDU_QUEUE_CONCURRENCY=3
ZENDU_QUEUE_PROBE=1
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

say "installing prompts and slash commands"
"$WRAPPER" install --force || warn "could not write prompts; run: zenducode install"

# --------------------------------------------------------------------- warm

if [ "$WANT_WARM" -eq 1 ]; then
  say "warming rootless exit router (downloads usque into $STATE_DIR/bin on first run)"
  "$WRAPPER" route-ensure --no-wait || warn "router warm-up failed (offline?); it will start on first use: zenducode route-ensure"
fi

# --------------------------------------------------------------------- verify

say "verifying"
"$WRAPPER" --version >/dev/null || die "engine failed to start"
printf '\n'
"$WRAPPER" --version
[ -x "$INSTALL_DIR/zenducode" ] && say "engine  $INSTALL_DIR/zenducode"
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

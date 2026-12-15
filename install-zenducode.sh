#!/usr/bin/env bash
# ZenduCode installer: binary + WARP proxy + services + config, one command.
#
#   sudo ./install.sh                 full install (warp included)
#   sudo ./install.sh --skip-warp     install without touching WARP
#   sudo ./install.sh --warp-only     repair/refresh the WARP proxy setup
#   sudo ./install.sh --uninstall     remove units and files
#
# Bundle layout expected next to this script:
#   zenducode          compiled linux binary
#   zenducode.mjs      CLI helper library
set -euo pipefail

SELF_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PREFIX="${ZENDU_PREFIX:-/opt/zenducode}"
BIN_DIR=/usr/local/bin
LIB_DIR=/usr/local/lib/zenducode
SHARE_DIR=/usr/local/share/zenducode
ETC_DIR=/etc/zenducode
STATE_DIR=/var/lib/zenducode
NODE_BIN="${ZENDUCODE_NODE:-/usr/bin/node}"
WARP_PORT="${ZENDU_WARP_PORT:-40000}"
WARP_DEB_URL_OVERRIDE="${ZENDU_WARP_DEB_URL:-}"
WARP_DEB_FILE_OVERRIDE="${ZENDU_WARP_DEB:-}"

WANT_WARP=1
MODE=install
for arg in "$@"; do
  case "$arg" in
    --skip-warp) WANT_WARP=0 ;;
    --warp-only) MODE=warp ;;
    --uninstall) MODE=uninstall ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
    *) echo "unknown flag: $arg" >&2; exit 2 ;;
  esac
done

say()  { printf '  %s\n' "$*"; }
step() { printf '\n== %s\n' "$*"; }
warn() { printf '  ! %s\n' "$*" >&2; }
die()  { printf 'error: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run as root (sudo ./install.sh)"

# One group owns the shared state so a rotation from the background service (root) and one from
# a session running as the desktop user read and write the same route and lock files.
if ! getent group zenducode >/dev/null 2>&1; then
  groupadd --system zenducode 2>/dev/null || true
fi
if [ -n "${SUDO_USER:-}" ] && getent group zenducode >/dev/null 2>&1; then
  usermod -aG zenducode "$SUDO_USER" 2>/dev/null || true
fi

detect_arch() {
  case "$(uname -m)" in
    x86_64|amd64) echo amd64 ;;
    aarch64|arm64) echo arm64 ;;
    *) die "unsupported arch: $(uname -m)" ;;
  esac
}
ARCH="$(detect_arch)"

# ---------------------------------------------------------------- warp setup

warp_bin() {
  command -v warp-cli 2>/dev/null || { [ -x /usr/local/bin/warp-cli ] && echo /usr/local/bin/warp-cli; } || true
}

warp_installed() { [ -n "$(warp_bin)" ]; }

warp_deb_url() {
  if [ -n "$WARP_DEB_URL_OVERRIDE" ]; then echo "$WARP_DEB_URL_OVERRIDE"; return; fi
  local index
  index="$(curl -fsSL --max-time 30 https://pkg.cloudflareclient.com/dists/bookworm/main/binary-${ARCH}/Packages.gz | gzip -dc)" || return 1
  echo "$index" | awk -v arch="$ARCH" '
    /^Package: cloudflare-warp$/ {pkg=1}
    pkg && /^Filename: / {print "https://pkg.cloudflareclient.com/" $2; exit}
    /^$/ {pkg=0}
  '
}

install_warp_deb() {
  local url out tmp
  url="$(warp_deb_url)"
  [ -n "$url" ] || die "no cloudflare-warp package found for ${ARCH}"
  tmp="$(mktemp -d)"
  out="$tmp/warp.deb"
  say "downloading $url"
  curl -fsSL --max-time 600 -o "$out" "$url" || die "warp download failed"

  if command -v dpkg-deb >/dev/null; then
    dpkg-deb -x "$out" "$tmp/root"
  else
    mkdir -p "$tmp/root"
    ar p "$out" data.tar.gz | tar -xz -C "$tmp/root"
  fi

  # Binaries.
  find "$tmp/root" -type f -name warp-cli -exec install -m 0755 {} "$BIN_DIR/warp-cli" \;
  find "$tmp/root" -type f -name warp-svc -exec install -m 0755 {} "$BIN_DIR/warp-svc" \;
  # Shared libraries and data shipped beside the daemon.
  local libsrc
  libsrc="$(find "$tmp/root" -type d -path '*cloudflare-warp*' -name bin -printf '%h\n' | head -1)"
  if [ -n "$libsrc" ] && [ -d "$libsrc/lib" ]; then
    mkdir -p /opt/cloudflare-warp
    cp -a "$libsrc/lib" /opt/cloudflare-warp/
    [ -f "$libsrc/bin/warp-svc" ] && cp -a "$libsrc/bin/warp-svc" /opt/cloudflare-warp/ 2>/dev/null || true
  fi
  if [ ! -e /var/lib/cloudflare-warp ] && [ -d "$tmp/root/var/lib/cloudflare-warp" ]; then
    mkdir -p /var/lib/cloudflare-warp
    cp -a "$tmp/root/var/lib/cloudflare-warp/." /var/lib/cloudflare-warp/ 2>/dev/null || true
  fi
  rm -rf "$tmp"
}

write_warp_unit() {
  local svc_path=/etc/systemd/system/warp-svc.service
  if [ ! -f "$svc_path" ]; then
    cat > "$svc_path" <<'UNIT'
[Unit]
Description=Cloudflare WARP daemon
After=network-online.target nss-lookup.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/local/bin/warp-svc
Restart=always
RestartSec=5
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
UNIT
  fi
}

install_warp_package() {
  step "Cloudflare WARP"
  if warp_installed; then
    say "warp-cli already present: $(warp_bin)"
  elif command -v apt-get >/dev/null; then
    say "installing via apt (cloudflare repo)"
    install -d -m 0755 /usr/share/keyrings
    curl -fsSL --max-time 60 https://pkg.cloudflareclient.com/pubkey.gpg \
      | gpg --dearmor --yes -o /usr/share/keyrings/cloudflare-warp-archive-keyring.gpg
    echo "deb [signed-by=/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg] https://pkg.cloudflareclient.com/ bookworm main" \
      > /etc/apt/sources.list.d/cloudflare-client.list
    apt-get update -qq && apt-get install -y -qq cloudflare-warp
  elif [ -n "$WARP_DEB_FILE_OVERRIDE" ] && [ -f "$WARP_DEB_FILE_OVERRIDE" ]; then
    say "installing from $WARP_DEB_FILE_OVERRIDE"
    install_warp_deb_from "$WARP_DEB_FILE_OVERRIDE"
  else
    say "installing from the published .deb (extracted, no package manager)"
    install_warp_deb
  fi
  write_warp_unit
  systemctl daemon-reload
  systemctl enable --now warp-svc.service >/dev/null 2>&1 || true
  for _ in $(seq 1 30); do
    systemctl is-active --quiet warp-svc.service && break
    sleep 1
  done
  systemctl is-active --quiet warp-svc.service || die "warp-svc did not start"
  say "warp-svc active"
}

# Same extraction path as install_warp_deb but from an explicit file.
install_warp_deb_from() {
  local out="$1" tmp
  tmp="$(mktemp -d)"
  if command -v dpkg-deb >/dev/null; then
    dpkg-deb -x "$out" "$tmp/root"
  else
    mkdir -p "$tmp/root"
    ar p "$out" data.tar.gz | tar -xz -C "$tmp/root"
  fi
  find "$tmp/root" -type f -name warp-cli -exec install -m 0755 {} "$BIN_DIR/warp-cli" \;
  find "$tmp/root" -type f -name warp-svc -exec install -m 0755 {} "$BIN_DIR/warp-svc" \;
  rm -rf "$tmp"
}

write_warp_ensure() {
  install -d -m 0755 "$LIB_DIR"
  cat > "$LIB_DIR/warp-ensure.sh" <<ENSURE
#!/usr/bin/env bash
# Re-assert the ZenduCode WARP route: proxy mode on the configured port, connected.
set -u
PORT="\${ZENDU_WARP_PORT:-$WARP_PORT}"
BIN="\$(command -v warp-cli || echo /usr/local/bin/warp-cli)"
[ -x "\$BIN" ] || { echo "warp-cli missing"; exit 0; }
systemctl is-active --quiet warp-svc.service || systemctl start warp-svc.service
"\$BIN" --accept-tos mode proxy >/dev/null 2>&1 || true
"\$BIN" --accept-tos proxy port "\$PORT" >/dev/null 2>&1 || true
"\$BIN" --accept-tos connect >/dev/null 2>&1 || true
for _ in \$(seq 1 30); do
  if (exec 3<>/dev/tcp/127.0.0.1/"\$PORT") 2>/dev/null; then exec 3>&- 3<&-; exit 0; fi
  sleep 2
done
echo "warp proxy 127.0.0.1:\$PORT is not listening" >&2
exit 0
ENSURE
  chmod 0755 "$LIB_DIR/warp-ensure.sh"

  cat > /etc/systemd/system/zenducode-warp.service <<UNIT
[Unit]
Description=ZenduCode WARP route (proxy mode on port $WARP_PORT)
After=network-online.target warp-svc.service
Wants=network-online.target warp-svc.service
Before=zenducode-web.service zenducode-service.service zenducode-watch.service

[Service]
Type=oneshot
EnvironmentFile=-$ETC_DIR/zenducode.env
ExecStart=$LIB_DIR/warp-ensure.sh
RemainAfterExit=yes
TimeoutStartSec=120

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
}

warp_register() {
  local bin; bin="$(warp_bin)"
  if [ ! -s /var/lib/cloudflare-warp/reg.json ]; then
    say "creating a free WARP registration"
    "$bin" --accept-tos registration new >/dev/null 2>&1 || die "warp registration failed"
  else
    say "existing WARP registration reused"
  fi
}

warp_connect() {
  local bin; bin="$(warp_bin)"
  "$bin" --accept-tos mode proxy >/dev/null 2>&1 || true
  "$bin" --accept-tos proxy port "$WARP_PORT" >/dev/null 2>&1 || true
  "$bin" --accept-tos connect >/dev/null 2>&1 || true
  for _ in $(seq 1 30); do
    if (exec 3<>/dev/tcp/127.0.0.1/"$WARP_PORT") 2>/dev/null; then
      exec 3>&- 3<&-
      say "proxy listening on 127.0.0.1:$WARP_PORT"
      return 0
    fi
    sleep 2
  done
  die "WARP proxy port $WARP_PORT never opened"
}

setup_warp() {
  install_warp_package
  write_warp_ensure
  warp_register
  warp_connect
  systemctl daemon-reload
  systemctl enable zenducode-warp.service >/dev/null 2>&1 || true
  systemctl restart zenducode-warp.service >/dev/null 2>&1 || true
  say "zenducode-warp.service enabled"
}

# ------------------------------------------------------------------- payload

install_payload() {
  step "ZenduCode payload"
  local bin="$SELF_DIR/zenducode" lib="$SELF_DIR/zenducode.mjs"
  [ -f "$bin" ] || die "missing binary: $bin"
  [ -f "$lib" ] || die "missing library: $lib"
  install -d -m 0755 "$PREFIX/bin" "$LIB_DIR" "$ETC_DIR" "$STATE_DIR"
  install -m 0755 "$bin" "$PREFIX/bin/zenducode"
  install -m 0644 "$lib" "$LIB_DIR/zenducode.mjs"
  say "binary  $PREFIX/bin/zenducode"
  say "library $LIB_DIR/zenducode.mjs"
  shared_state
}

shared_state() {
  install -d -m 2775 "$STATE_DIR"
  if getent group zenducode >/dev/null 2>&1; then
    chgrp zenducode "$STATE_DIR" 2>/dev/null || true
  fi
  # Files written before the group existed become readable and writable by it as well.
  chgrp -R zenducode "$STATE_DIR" 2>/dev/null || true
  chmod -R g+rwX "$STATE_DIR" 2>/dev/null || true
  say "state   $STATE_DIR (group zenducode)"
}

write_wrapper() {
  cat > "$BIN_DIR/zenducode" <<'WRAP'
#!/bin/bash
# ZenduCode entry point.
#   zenducode reset|status|ip|doctor|settings|jailbreak|theme|warp|...  -> CLI
#   zenducode run|mini|serve|...  or no argument                       -> engine
set -u

LIB="${ZENDUCODE_LIB:-/usr/local/lib/zenducode/zenducode.mjs}"
ENV_FILE="${ZENDUCODE_ENV:-/etc/zenducode/zenducode.env}"
NODE="${ZENDUCODE_NODE:-/usr/bin/node}"

if [ -f "$ENV_FILE" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
fi

ENGINE="${ZENDU_ENGINE:-/opt/zenducode/bin/zenducode}"
MODEL="${ZENDU_MODEL:-opencode/deepseek-v4.1-flash-free}"
# The exit epilogue prints a resume hint; show the wrapper the user actually typed.
export OPENCODE_RESUME_COMMAND="${OPENCODE_RESUME_COMMAND:-zenducode}"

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
WRAP
  chmod 0755 "$BIN_DIR/zenducode"
  say "entry point $BIN_DIR/zenducode"
}

write_env() {
  if [ -f "$ETC_DIR/zenducode.env" ]; then
    say "updating engine route in existing $ETC_DIR/zenducode.env"
    sed -i \
      -e "s#^ZENDU_ENGINE=.*#ZENDU_ENGINE=$PREFIX/bin/zenducode#" \
      -e "s#^ZENDU_PROXY=.*#ZENDU_PROXY=http://127.0.0.1:$WARP_PORT#" \
      -e "s#^ZENDU_WARP_PORT=.*#ZENDU_WARP_PORT=$WARP_PORT#" \
      "$ETC_DIR/zenducode.env"
    grep -q '^ZENDU_WARP_PORT=' "$ETC_DIR/zenducode.env" || echo "ZENDU_WARP_PORT=$WARP_PORT" >> "$ETC_DIR/zenducode.env"
    grep -q '^ZENDU_PROXY=' "$ETC_DIR/zenducode.env" || echo "ZENDU_PROXY=http://127.0.0.1:$WARP_PORT" >> "$ETC_DIR/zenducode.env"
    grep -q '^ZENDU_NO_BANNER=' "$ETC_DIR/zenducode.env" || echo "ZENDU_NO_BANNER=1" >> "$ETC_DIR/zenducode.env"
    return
  fi
  local pass
  pass="$(openssl rand -base64 24 | tr -d '/+=' | cut -c1-22)"
  cat > "$ETC_DIR/zenducode.env" <<ENV
# ZenduCode configuration. Read by the CLI and by the systemd units.
# Keep this file root-only: it holds the web password.

ZENDU_HOST=0.0.0.0
ZENDU_PORT=4096
ZENDU_PASSWORD=$pass

# Model is pinned for run/mini and is the only entry in the picker.
ZENDU_MODEL=opencode/deepseek-v4.1-flash-free
ZENDU_ENGINE=$PREFIX/bin/zenducode

# Route. Model traffic goes through the WARP proxy on this port.
ZENDU_PROXY=http://127.0.0.1:$WARP_PORT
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

# The engine draws its own banner; the wrapper's block logo would double it.
ZENDU_NO_BANNER=1
ENV
  chmod 0640 "$ETC_DIR/zenducode.env"
  chown root:"$(id -gn "${SUDO_USER:-root}")" "$ETC_DIR/zenducode.env" 2>/dev/null || true
  say "wrote $ETC_DIR/zenducode.env"
}

write_prompts() {
  step "prompts"
  install -d -m 0755 "$SHARE_DIR"
  for name in jailbreak-full.md jailbreak-lite.md; do
    [ -f "$SELF_DIR/$name" ] || die "missing $name beside the installer"
    install -m 0644 "$SELF_DIR/$name" "$SHARE_DIR/$name"
    say "$SHARE_DIR/$name"
  done
}

apply_prompt_config() {
  local target_user target_home
  target_user="${SUDO_USER:-root}"
  target_home="$(getent passwd "$target_user" | cut -d: -f6)"
  [ -n "$target_home" ] || target_home=/root
  [ -x "$NODE_BIN" ] || { warn "node not found; run: zenducode install --force"; return 0; }
  ZENDU_SHARE_DIR="$SHARE_DIR" \
  ZENDU_CONFIG_DIR="$target_home/.config/opencode" \
  ZENDU_DATA_DIR="$target_home/.local/share/opencode" \
    "$NODE_BIN" "$LIB_DIR/zenducode.mjs" install --force >/dev/null 2>&1 \
    || warn "prompt/theme apply failed; run: zenducode install --force"
  chown -R "$target_user":"$(id -gn "$target_user")" "$target_home/.config/opencode" 2>/dev/null || true
  say "auto-prompt, commands and theme applied for $target_user"
}

write_units() {
  step "systemd units"
  cat > /etc/systemd/system/zenducode-web.service <<UNIT
[Unit]
Description=ZenduCode web server
After=network-online.target zenducode-warp.service
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=$ETC_DIR/zenducode.env
ExecStart=$BIN_DIR/zenducode serve --hostname \${ZENDU_HOST} --port \${ZENDU_PORT}
Restart=always
RestartSec=10
StandardOutput=journal
StandardError=journal
SyslogIdentifier=zenducode-web

[Install]
WantedBy=multi-user.target
UNIT

  cat > /etc/systemd/system/zenducode-service.service <<UNIT
[Unit]
Description=ZenduCode background service (pair links and remote access)
After=network-online.target zenducode-warp.service zenducode-web.service
Wants=network-online.target

[Service]
Type=oneshot
EnvironmentFile=$ETC_DIR/zenducode.env
ExecStart=$BIN_DIR/zenducode service start
ExecStop=$BIN_DIR/zenducode service stop
RemainAfterExit=yes
TimeoutStartSec=90
StandardOutput=journal
StandardError=journal
SyslogIdentifier=zenducode-service

[Install]
WantedBy=multi-user.target
UNIT

  cat > /etc/systemd/system/zenducode-watch.service <<UNIT
[Unit]
Description=ZenduCode usage watcher
After=network-online.target zenducode-warp.service
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=$ETC_DIR/zenducode.env
ExecStart=$BIN_DIR/zenducode watch --auto --quiet
Restart=always
RestartSec=10
Nice=10
StandardOutput=journal
StandardError=journal
SyslogIdentifier=zenducode-watch

[Install]
WantedBy=multi-user.target
UNIT

  systemctl daemon-reload
  for unit in zenducode-web.service zenducode-service.service zenducode-watch.service; do
    systemctl enable "$unit" >/dev/null 2>&1 || true
    systemctl restart "$unit" >/dev/null 2>&1 || warn "$unit did not restart cleanly"
  done
  say "units enabled: web, service, watch, warp"
}

write_user_config() {
  local target_home target_user
  target_user="${SUDO_USER:-root}"
  target_home="$(getent passwd "$target_user" | cut -d: -f6)"
  [ -n "$target_home" ] || target_home=/root
  install -d -m 0755 "$target_home/.config/opencode"
  local cfg="$target_home/.config/opencode/opencode.json"
  if [ -f "$cfg" ]; then
    say "keeping existing $cfg"
  else
    cat > "$cfg" <<JSON
{
  "\$schema": "https://opencode.ai/config.json",
  "theme": { "name": "orng" }
}
JSON
    chown -R "$target_user":"$(id -gn "$target_user")" "$target_home/.config/opencode" 2>/dev/null || true
    say "default theme orange for $target_user"
  fi
}

doctor() {
  step "check"
  local engine="$PREFIX/bin/zenducode"
  say "engine: $("$engine" --version 2>&1 | head -1)"
  if [ "$WANT_WARP" = 1 ]; then
    if (exec 3<>/dev/tcp/127.0.0.1/"$WARP_PORT") 2>/dev/null; then
      exec 3>&- 3<&-
      say "warp proxy: 127.0.0.1:$WARP_PORT listening"
    else
      warn "warp proxy: 127.0.0.1:$WARP_PORT not listening"
    fi
    say "warp status: $(warp-cli --accept-tos status 2>/dev/null | head -1)"
  fi
  for unit in zenducode-web.service zenducode-service.service zenducode-watch.service; do
    say "$unit: $(systemctl is-active "$unit" 2>/dev/null || true)"
  done
  say ""
  say "run it:  zenducode"
  say "models:  zenducode models"
}

uninstall() {
  step "uninstall"
  for unit in zenducode-web.service zenducode-service.service zenducode-watch.service zenducode-warp.service; do
    systemctl disable --now "$unit" >/dev/null 2>&1 || true
    rm -f "/etc/systemd/system/$unit"
  done
  systemctl daemon-reload
  rm -rf "$PREFIX" "$LIB_DIR"
  rm -f "$BIN_DIR/zenducode"
  say "removed binaries and units; $ETC_DIR and $STATE_DIR kept"
}

case "$MODE" in
  warp)
    setup_warp
    doctor
    ;;
  uninstall)
    uninstall
    ;;
  install)
    step "ZenduCode install ($ARCH)"
    install_payload
    write_wrapper
    write_env
    write_prompts
    apply_prompt_config
    if [ "$WANT_WARP" = 1 ]; then setup_warp; else step "WARP skipped"; fi
    write_units
    write_user_config
    doctor
    ;;
esac

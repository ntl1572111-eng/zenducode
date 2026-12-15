# ZenduCode

Self-hosted coding agent for Linux x86_64 and aarch64. One binary, one wrapper, one config file —
with an exit route you can rotate when the free tier runs dry.

![ZenduCode TUI](docs/screenshot.png)

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/ntl1572111-eng/zenducode/main/install.sh | sudo bash
```

With the systemd units:

```bash
curl -fsSL https://raw.githubusercontent.com/ntl1572111-eng/zenducode/main/install.sh | sudo bash -s -- --with-service
```

The installer drops the engine in `/opt/zenducode/bin/zenducode`, the helper in
`/usr/local/lib/zenducode/zenducode.mjs`, the wrapper in `/usr/local/bin/zenducode`, and a config in
`/etc/zenducode/zenducode.env`. It also installs the **Cloudflare WARP client** if missing
(apt / dnf / AUR `cloudflare-warp-bin`), registers it, switches it to proxy mode on port `40000`,
connects, and waits until the proxy answers with `warp=on`.

Then:

```bash
zenducode
```

The engine never asks to update itself. Updates come from rerunning this installer — the upstream
release feed is not used.

## Requirements

- Linux **x86_64** or **aarch64** (the installer picks the matching engine)
- Node.js 18+ (installed automatically if missing)
- root for install, not for use
- Cloudflare WARP reachable on first run — the installer registers it

## Commands

| Command | What it does |
| --- | --- |
| `zenducode` | start the TUI |
| `zenducode run "prompt"` | one-shot, model pinned |
| `zenducode reset --force-rotate` | rotate the WARP exit now |
| `zenducode reset --force-rotate --progress` | same, one line per step |
| `zenducode status` | engine, route, tunnel, reset budget |
| `zenducode doctor` | nine checks, `ok` or the reason |
| `zenducode ip` | current exit address |
| `zenducode pair` | pair link + QR for a browser or phone |
| `zenducode service start` | background service (port 49374) |
| `zenducode web` | web UI on `:4096` |
| `zenducode watch --auto` | rotate automatically when the limit hits |

Inside the TUI: `/reset` and `/zreset` open a live dialog that streams the rotation steps.

## Reset and rotation

The engine dials through `http://127.0.0.1:40000`, the WARP proxy. Rotating means: rotate the WARP
keys, reconnect, wait for a different exit, then probe the free tier on the new address.

```bash
zenducode reset --force-rotate            # rotate regardless of the quota check
zenducode reset --force-rotate --cold     # also stop running engines first
zenducode reset --force-rotate --detach   # background it, keep the session up
```

On a spent exit the agent rotates and continues on its own — the only signal is a toast. Nothing
interrupts the turn.

If rotation reports `route unchanged`, the engine is not on the proxy. Check:

```bash
zenducode env | grep -i proxy       # must show http://127.0.0.1:40000
curl -x http://127.0.0.1:40000 https://www.cloudflare.com/cdn-cgi/trace | grep warp=on
```

## Config

`/etc/zenducode/zenducode.env`:

```bash
ZENDU_MODEL=opencode/deepseek-v4.1-flash-free
ZENDU_PROXY=http://127.0.0.1:40000
ZENDU_WARP_PORT=40000
ZENDU_MAX_PER_HOUR=30
ZENDU_ATTEMPTS=3
ZENDU_WAIT_MS=60000
ZENDU_STATE_DIR=/var/lib/zenducode
export OPENCODE_RESUME_COMMAND=zenducode
```

`OPENCODE_RESUME_COMMAND` is what the TUI prints after `Ctrl+C` (`Continue  zenducode -s ses_…`).

## Services

`--with-service` installs three units:

| Unit | Role |
| --- | --- |
| `zenducode-web` | `serve` on `${ZENDU_HOST}:${ZENDU_PORT}` (default `0.0.0.0:4096`) |
| `zenducode-watch` | auto-rotate on limit |
| `zenducode-service` | background service for pair links |

```bash
systemctl status zenducode-web zenducode-watch zenducode-service
journalctl -u zenducode-watch -f
```

The web server prints a fresh password on every restart — re-pair after restarting it.

## Update

Rerun the installer. It backs up the previous engine to
`/opt/zenducode/bin/zenducode.bak.<timestamp>` and leaves `/etc/zenducode/zenducode.env` alone.

```bash
curl -fsSL https://raw.githubusercontent.com/ntl1572111-eng/zenducode/main/install.sh | sudo bash
```

## Uninstall

```bash
sudo systemctl disable --now zenducode-web zenducode-watch zenducode-service 2>/dev/null
sudo rm -f /etc/systemd/system/zenducode-*.service
sudo rm -rf /opt/zenducode /usr/local/lib/zenducode /etc/zenducode /var/lib/zenducode
sudo rm -f /usr/local/bin/zenducode
```

## Layout

```
/opt/zenducode/bin/zenducode        engine
/usr/local/lib/zenducode/zenducode.mjs   helper (reset, status, pair, watch)
/usr/local/bin/zenducode            wrapper (route, model pin, logo)
/etc/zenducode/zenducode.env        config
/var/lib/zenducode                  reset state and lock
```

## Notes

- Engines embed the full web UI (Rune wasm bundle) alongside the TUI and the API: `zenducode web`
  and `zenducode pair` serve a complete browser app.
- `zenducode reset` writes to `/var/lib/zenducode` — keep that on persistent storage.
- Source is this repository. Engine builds are produced from `packages/cli` with `bun run build`
  (targets `linux-x64` and `linux-arm64`). The web bundle is built first from `packages/desktop`
  with `pwsh -NoProfile -File scripts/web.ps1 -NoServe` and placed at `packages/desktop/target/web`.

# ZenduCode

Self-hosted coding agent for Linux x86_64/aarch64 and Windows x64. One binary, one wrapper, one
config file — with a rootless exit route that rotates on its own when the free tier runs dry.

![ZenduCode TUI](docs/screenshot.png)

## Install

No root. Everything lives under your home directory:

```bash
curl -fsSL https://raw.githubusercontent.com/ntl1572111-eng/zenducode/main/install.sh | bash
```

The installer writes:

| What | Where (user install) | Where (root install) |
| --- | --- | --- |
| executable (engine + router + API + helpers) | `~/.local/lib/zenducode/bin/zenducode` | `/opt/zenducode/bin/zenducode` |
| wrapper | `~/.local/bin/zenducode` | `/usr/local/bin/zenducode` |
| config | `~/.config/zenducode/zenducode.env` | `/etc/zenducode/zenducode.env` |
| state | `~/.local/state/zenducode` | `/var/lib/zenducode` |

The executable is self-contained: the engine, the rootless `usque` route router, the
OpenAI/Anthropic API server, the watcher and all host helpers live inside it. No Node.js is
required on the host. At the end the installer starts the rootless router (non-blocking, so a
temporarily dry pool never stalls the install), which downloads the userspace `usque` WARP
client into `<state>/bin/usque` (no kernel module, no system service, no `warp-cli`).

Use `--with-service` as root if you also want systemd units (`zenducode-router`,
`zenducode-api`, `zenducode-web`, `zenducode-watch`, `zenducode-service`). The legacy system
`warp-cli` backend remains available as root with `--with-warp-cli`.

Then:

```bash
zenducode
```

Windows x64, no administrator rights:

```powershell
irm https://raw.githubusercontent.com/ntl1572111-eng/zenducode/main/install.ps1 | iex
```

The PowerShell installer puts everything under `%LOCALAPPDATA%\zenducode` (the single
`zenducode.exe`, state, `usque.exe`) and `%APPDATA%\zenducode` (config), writes `zenducode.cmd`,
and adds only that user folder to your **user** PATH. It never touches the machine PATH,
services, drivers, or Program Files. No Node.js is required.

```powershell
zenducode
zenducode api --port 4000
```

The engine never asks to update itself. Updates come from rerunning this installer — the upstream
release feed is not used.

## Requirements

- Linux **x86_64** or **aarch64**, or Windows **x64** (the installer picks the matching engine)
- No runtime dependencies (the executable embeds Node runtime, router, API and helpers)
- Outbound HTTPS to `github.com`, `opencode.ai` and Cloudflare WARP endpoints
- No root on Linux, no administrator rights on Windows, for anything in the default install

## Commands

| Command | What it does |
| --- | --- |
| `zenducode` | start the TUI |
| `zenducode run "prompt"` | one-shot, model pinned |
| `zenducode api` | OpenAI + Anthropic (Claude Code) compatible API server on `127.0.0.1:4000` |
| `zenducode route-ensure` | start (or wait for) the rootless exit router |
| `zenducode route-stop` | stop the rootless exit router |
| `zenducode route --quiet` | rotate to a fresh exit, nothing else touched |
| `zenducode reset --force\|--force-rotate` | rotate the exit now, breaking any stale/corrupt reset lock |
| `zenducode reset --force --progress` | same, one line per step |
| `zenducode quota` | send a 1-token completion through the active route; reports alive/dry + retry-after |
| `zenducode status` | engine, route, router, tunnel, reset budget |
| `zenducode doctor` | checks, `ok` or the reason |
| `zenducode ip` | current exit address |
| `zenducode pair` | pair link + QR for a browser or phone |
| `zenducode service start` | background service (port 49374) |
| `zenducode web` | web UI on `:4096` |
| `zenducode watch --auto` | rotate automatically when the limit hits |
| `zenducode jailbreak on\|off\|show` | toggle and inspect auto-jailbreak |
| `zenducode jailbreak preset full\|lite` | switch the built-in prompt |
| `zenducode jailbreak extra <text>` | append custom prompt text (`clear` removes it) |
| `zenducode jailbreak reset` | restore the default full prompt, on, no extra |
| `zenducode install [--force]` | write prompts, slash commands and configs |

Inside the TUI: `/reset` and `/zreset` open a live dialog that streams the rotation steps.
`/jailbreak` shows auto-jailbreak state and prompt info; `/jailbreak on|off`,
`/jailbreak preset full|lite`, `/jailbreak extra <text>` and `/jailbreak reset` configure it.
The verified default full and lite prompts ship inside the helper and are mirrored under
`prompts/`, so a fresh or headless install always has a working default before anything is tuned.

## Rootless exit router

`zenducode route-ensure` starts a small TCP dispatcher on `127.0.0.1:40000` plus an HTTP
control endpoint on `127.0.0.1:40001`. Behind it is a FIFO queue of clean `usque` (userspace
MASQUE/WARP) identities on private loopback ports, provisioned and replenished continuously in
the background (`ZENDU_QUEUE_SIZE` standbys, `ZENDU_QUEUE_CONCURRENCY` at a time). No root, no
kernel modules, no system packages; `usque` downloads into `<state>/bin` on first run.

- Every client connection (TUI engine, API server, `curl -x`) dials the fixed proxy port.
- The active exit is the head of the queue. On a free-tier limit the router retires it and
  switches new connections to the next clean queued exit in milliseconds. Connections already
  in flight keep draining on the old exit (streaming responses finish untouched), then it is
  reaped and its slot is immediately re-provisioned with a fresh identity.
- If the queue is empty, new connections wait on the front port instead of failing; they are
  released the moment a clean exit becomes ready. No 503s, no dropped requests.
- Each queued identity is verified fresh: its own usque registration, `warp=on` via
  `/cdn-cgi/trace`, an exit IP not seen in the spent/active/queued sets, and (with
  `ZENDU_QUEUE_PROBE=1`, the default) a one-token upstream completion that confirms the free
  quota is alive on that exit before it enters the queue. Set `ZENDU_QUEUE_PROBE=0` for
  trace-only verification.
- The router tracks quota state reported by queue probes, rotation probes, the API and the CLI:
  `alive`/`dry`, `retryAfter`, `until`, `dryStreak`. Only router probe results drive the pool
  dry streak: after repeated dry probes it pauses new identity provisioning until a bounded
  recheck (`ZENDU_QUOTA_RECHECK_MS`), instead of burning identities against a dry free tier.
  Registration throttling from Cloudflare (HTTP 429/1015 or a non-JSON register error) gets a
  separate shared exponential backoff with provisioning concurrency reduced to one.
  API/CLI `POST /quota` reports update the displayed state without stalling the standby queue.
- Long-idle standbys stay safe: every queued exit gets a cheap Cloudflare trace health check
  every `ZENDU_QUEUE_HEALTH_MS` (default 30s, no upstream quota spent). Two consecutive trace
  failures or an exit-IP change drop and replace it. Quota freshness (`verifiedAt`) is not
  re-probed in a timer loop; when a standby older than `ZENDU_QUEUE_VERIFY_TTL_MS` is actually
  picked for activation (or the active exit), its own one-token quota probe runs first and a
  spent exit is skipped, never activated. Queued entries only advertise `clean`/standby after
  health is confirmed; initial activation after a restart also verifies before switching.
- The router state is `<state>/router.json`, logs in `<state>/router.log`, slot configs in
  `<state>/queue/slot-*/config-*.json` (pruned to the newest two per slot).
- Control API: `GET /status` (includes live quota state, `pool` dry/backoff state and the clean
  standby `queue`), `POST /rotate` (optional `?timeoutMs=`), `POST /quota`, `POST /shutdown` on
  `127.0.0.1:40001`.

Rotation is silent. When the engine's model call hits the quota line it rotates, waits a short
settle, and sends the same call again on the fresh exit — no toast, no retry row, no failure text
on screen. `zenducode route --quiet` does the same rotation from the CLI.

## API server

```bash
zenducode api                       # 127.0.0.1:4000, through the same router as the TUI
zenducode api --port 4100 --api-key sk-local
```

Flags: `--host`, `--port`, `--model`, `--api-key`. Environment: `ZENDU_API_HOST`,
`ZENDU_API_PORT`, `ZENDU_API_KEY`, `ZENDU_API_MODEL`, `ZENDU_API_MAX_ROTATIONS` (default 1000),
`ZENDU_API_DRY_WAIT` (default on; set `0` to surface quota errors instead of holding),
`ZENDU_API_DRY_WAIT_MAX_S` (default 7200), `ZENDU_API_DRY_ROTATIONS` (default 3; per-request
long-window rotation cap before holding), `ZENDU_API_ROTATE_SHORT_MS` (default 30000; router
rotate wait before falling back to the quota hold), `ZENDU_ROUTE_WAIT_MS` (default 120000;
router start wait), `ZENDU_QUEUE_VERIFY_TTL_MS` (default 120000; quota freshness before an
activation re-probe), `ZENDU_QUEUE_HEALTH_MS` (default 30000; trace liveness health check for
active and queued exits).

OpenAI-compatible:

- `GET /v1/models`, `GET /v1/models/:id`
- `POST /v1/chat/completions` (streaming SSE and non-streaming, tool calls translated)

Anthropic / Claude Code compatible:

- `POST /v1/messages` (streaming SSE and non-streaming, tool use translated)
- `POST /v1/messages/count_tokens`
- `GET /v1/models` for Claude Code model discovery

Any client model name is mapped to the pinned default
`opencode/deepseek-v4.1-flash-free` (override with `--model`). Requests ride the same router
proxy; on a quota reply the server reports the dry state + `retry-after` to the router, rotates,
and retries the upstream call, keeping the client's connection open. When the whole pool is dry
or no clean standby is ready, it holds the request until the quota window elapses (or the router
reports an alive exit), then rotates to a freshly verified exit and retries. A client disconnect
aborts the wait. A successful 200 reports quota `alive` back to the router. Quota errors are
never surfaced while dry-wait is enabled; non-quota upstream errors pass through unchanged.

Claude Code:

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:4000
export ANTHROPIC_AUTH_TOKEN=unused
claude
```

OpenAI SDK clients:

```python
from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:4000/v1", api_key="unused")
```

## Reset and rotation

The router works in userspace, so nothing depends on `systemctl` or `/etc`. `zenducode reset`
keeps the tunnel: it rotates via the router, verifies the exit address changed through the proxy,
and records the reset.

```bash
zenducode reset --force                   # rotate regardless of the quota check (alias: --force-rotate)
zenducode reset --force --cold            # also stop running engines first
zenducode reset --force --detach          # background it, keep the session up
zenducode quota                           # check quota state through the active exit
```

Check the route:

```bash
zenducode env | grep -i proxy       # must show http://127.0.0.1:40000
curl -x http://127.0.0.1:40000 https://www.cloudflare.com/cdn-cgi/trace | grep warp=on
curl -s http://127.0.0.1:40001/status
zenducode doctor
```

`reset --force` / `-f` breaks a stale, dead-PID or corrupt `reset.lock` immediately instead of
waiting behind a previous process. A live reset heartbeats its lock every 3 s; normal resets
still wait for it, while force gets the lock at once.

## Config

`~/.config/zenducode/zenducode.env` (user install) or `/etc/zenducode/zenducode.env` (root):

```bash
ZENDU_MODEL=opencode/deepseek-v4.1-flash-free
ZENDU_PROXY=http://127.0.0.1:40000
ZENDU_WARP_PORT=40000
ZENDU_ROUTE_BACKEND=rootless
ZENDU_QUEUE_SIZE=4
ZENDU_QUEUE_CONCURRENCY=3
ZENDU_QUEUE_PROBE=1
ZENDU_QUEUE_WAIT_MS=600000
ZENDU_QUEUE_VERIFY_TTL_MS=120000
ZENDU_QUOTA_DRY_PROBES=3
ZENDU_QUOTA_RECHECK_MS=120000
ZENDU_QUOTA_MAX_WAIT_S=7200
ZENDU_MAX_PER_HOUR=30
ZENDU_ATTEMPTS=3
ZENDU_WAIT_MS=60000
ZENDU_COOLDOWN_MS=600000
ZENDU_STATE_DIR=/home/you/.local/state/zenducode
ZENDU_API_HOST=127.0.0.1
ZENDU_API_PORT=4000
export OPENCODE_RESUME_COMMAND=zenducode
```

Environment variables override the file. `OPENCODE_RESUME_COMMAND` is what the TUI prints after
`Ctrl+C` (`Continue  zenducode -s ses_...`).

## Services (root, optional)

`--with-service` installs five units:

| Unit | Role |
| --- | --- |
| `zenducode-router` | rootless exit router (`route-serve`) |
| `zenducode-api` | OpenAI + Anthropic compatible API on `127.0.0.1:4000` |
| `zenducode-web` | `serve` on `${ZENDU_HOST}:${ZENDU_PORT}` (default `0.0.0.0:4096`) |
| `zenducode-watch` | auto-rotate on limit |
| `zenducode-service` | background service for pair links |

```bash
systemctl status zenducode-router zenducode-api zenducode-web
journalctl -u zenducode-api -f
```

## Build

Engine and embedded web UI are built on GitHub Actions
(`.github/workflows/build-zenducode.yml`, `workflow_dispatch`) for `linux-x64`, `linux-arm64`
and `windows-x64`. The `publish` job uploads `zenducode-linux-x64`, `zenducode-linux-arm64`,
`zenducode-windows-x64.exe` and their `.sha256` files to release `v1.2` with `--clobber`.

## Update

Rerun the installer. It backs up the previous engine next to the binary
(`zenducode.bak.<timestamp>`) and leaves the config file alone.

## Uninstall

User install:

```bash
rm -rf ~/.local/lib/zenducode ~/.local/state/zenducode ~/.config/zenducode
rm -f ~/.local/bin/zenducode
```

Root install with units:

```bash
sudo systemctl disable --now zenducode-router zenducode-api zenducode-web zenducode-watch zenducode-service 2>/dev/null
sudo rm -f /etc/systemd/system/zenducode-*.service
sudo rm -rf /opt/zenducode /usr/local/lib/zenducode /etc/zenducode /var/lib/zenducode
sudo rm -f /usr/local/bin/zenducode
```

## Notes

- Engines embed the full web UI (Rune wasm bundle) alongside the TUI and the API: `zenducode web`
  and `zenducode pair` serve a complete browser app.
- The rootless router needs only outbound HTTPS; `usque` is downloaded once into the state dir.
- Source is this repository. Engine builds are produced from `packages/cli` with `bun run build`
  (targets `linux-x64`, `linux-arm64` and `windows-x64`). The web bundle is built first from
  `packages/desktop` with `pwsh -NoProfile -File scripts/web.ps1 -NoServe` and placed at
  `packages/desktop/target/web`.

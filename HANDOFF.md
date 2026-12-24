# ZenduCode handoff — 2026-12-22 (v1.3)

## v1.3 summary

- `reset --force` / `-f` aliases parsed; corrupt/empty `reset.lock` removed; dead-PID, foreign
  and aged locks broken; force never waits on a prior reset. Reset rotation uses a bounded
  `/rotate?timeoutMs=`.
- Quota-aware router queue (`packages/cli/src/zendu/helper.mjs`): `ZENDU_QUEUE_PROBE` defaults
  on; each candidate gets a one-token completion via `probeUpstreamDetailed` before enqueue;
  router tracks `quota` (`alive`, `retryAfter`, `until`, `dryStreak`, `probeCooldownUntil`),
  exposes it in `GET /status`, accepts `POST /quota` reports from API/CLI/reset, pauses
  provisioning after repeated dry probes, and re-probes stale queued exits at rotation.
- API (`packages/cli/src/zendu/api.mjs`): 429 quota reports dry state to router, rotates when a
  clean standby exists, holds the same request through pool-dry quota windows
  (`waitForQuota`, `ZENDU_API_DRY_WAIT`, max `ZENDU_API_DRY_WAIT_MAX_S`), aborts on client
  disconnect, reports alive on 200; Sse chunk boundary normalization fixed; OpenAI + Anthropic
  streaming/non-streaming/tool-use verified against local mock upstream/router.
- New helper command `zenducode quota|probe` (`--help`, JSON output, reports to router);
  `doctor`/`ip`/`status` show quota state.
- Tests: `scripts/smoke-api.mjs` (mock upstream + mock router end-to-end for OpenAI/Anthropic,
  streaming, tools, 429 rotation, pool-dry hold, non-quota passthrough) and
  `scripts/smoke-reset.mjs` (corrupt/dead/foreign/stale lock force-reset). Both run in Actions
  on linux-x64; smoke-api also runs on windows-x64.
- Version bumped to 1.2 (`package.json`, `packages/cli/package.json`, helper VERSION, installers
  default tag, workflow `RELEASE_TAG`, README). `quota` added to `entry.ts` helper commands.


Audience: the coding agent on **192.168.1.19** (aarch64 Debian box, `root` shell available to
Operator). Read this file, then continue the work from "Next steps on this box".

Repo: `https://github.com/ntl1572111-eng/zenducode` (public, branch `main`).
Working copy used to author the last batch: Windows workstation `C:\Users\Administrator\AppData\Local\Temp\opencode\zc-git\src\ntl1572111-eng-zenducode-7e9c08a`
(not on this box; `main` is the source of truth).

---

## 1. Goal (Operator's ticket)

Ship ZenduCode on Linux x86_64 and aarch64 with:

- **Rootless IP-route rotation.** No sudo, no kernel module, no system systemd unit, no `warp-cli`.
  The same route serves the TUI and the API server. Requests stay queued while the exit IP
  rotates, and the user is **not** told about the rotation (no toast, no retry row, no error text).
- On a free-tier limit (`429 FreeUsageLimitError`) the engine rotates the exit automatically and
  re-sends the same call on the fresh exit.
- **`zenducode api`** serves both an **OpenAI-compatible API** and a **Claude Code / Anthropic
  compatible API** on `127.0.0.1:4000`, using the same router/rotation logic as the TUI.
- **GitHub Actions** builds both archs with the embedded web UI; `publish` uploads assets to
  release `v1.0`; `install.sh` is a one-liner; the engine never prompts for an update; the embedded
  web UI works; real text from the free model works.
- Newest ticket: push all context, build method and progress to 192.168.1.19 so the agent there
  continues (this file).

---

## 2. How to get the code on 192.168.1.19

```bash
# any user, no root needed
mkdir -p ~/zenducode-work && cd ~/zenducode-work
curl -fsSL https://raw.githubusercontent.com/ntl1572111-eng/zenducode/main/install.sh -o install.sh
# or clone if git is installed:
# git clone https://github.com/ntl1572111-eng/zenducode.git
```

To push follow-up commits you need your own GitHub credential on this box (e.g. export
`GH_TOKEN=...` or `gh auth login`). Do not commit tokens into the repo. The previous session
pushed files one by one through the GitHub Contents API because the Windows workstation had no
`git` or `bash`.

---

## 3. CI build — DONE (run 50035712271, success)

- Workflow: `.github/workflows/build-zenducode.yml` (`workflow_dispatch`, input `target` default
  `all`).
- Run **50035712271**, dispatched 2026-12-17T10:51:16Z on `main` HEAD `5d11181` (engine source is
  identical to `cec4c4a`; the last commit only touched `zenducode.mjs`).
- **Finished `completed / success` at 2026-12-17T11:24:38Z** (`web` success, both `build` legs
  linux-arm64 + linux-x64 success, `publish` success).
- Release `v1.0` was updated at 2026-12-17T11:24:36Z:
  - `zenducode-linux-arm64` — 266,259,448 B + `zenducode-linux-arm64.sha256` (88 B)
  - `zenducode-linux-x64` — 272,779,440 B + `zenducode-linux-x64.sha256` (86 B)
- Timing reference for future runs: `web` ~30 min, each `build` matrix leg ~3 min, `publish` ~25 s.
- `publish` job (needs `build`, `contents: write`): downloads artifacts matching
  `zenducode-linux-*` with `merge-multiple: true`, creates release `v1.0` if missing, then
  `gh release upload v1.0 --clobber dist/zenducode-linux-*`.
- Assets to expect on `v1.0`: `zenducode-linux-x64`, `zenducode-linux-x64.sha256`,
  `zenducode-linux-arm64`, `zenducode-linux-arm64.sha256` (~250–275 MB binaries).

Check from this box:

```bash
curl -fsSL https://api.github.com/repos/ntl1572111-eng/zenducode/actions/runs/50035712271/jobs \
  | grep -E '"name"|"status"|"conclusion"' | head -40
curl -fsSL https://api.github.com/repos/ntl1572111-eng/zenducode/releases/tags/v1.0 \
  | grep -E '"name"|"updated_at"|"size"'
```

If the run failed or was cancelled, re-dispatch:

```bash
curl -fsSL -X POST -H "Authorization: Bearer $GH_TOKEN" \
  -H "Accept: application/vnd.github+json" \
  https://api.github.com/repos/ntl1572111-eng/zenducode/actions/workflows/build-zenducode.yml/dispatches \
  -d '{"ref":"main","inputs":{"target":"all"}}'
```

Note: release `v1.0` tag still points at an older commit; CI only uploads assets to it. The
installer fetches helper scripts from `main` (`ZENDUCODE_REF`) and the engine from `v1.0`.

---

## 4. Commits pushed for this feature set (all on `main`)

| Commit | File | Notes |
| --- | --- | --- |
| `5f4ced2` | `zenducode-api.mjs` (new, ~41 KB) | OpenAI + Anthropic API server, exported `testing` helpers |
| `16949d8` | `packages/core/src/session/runner/retry.ts` | silent rotation: removed toast "route rotated · continuing", `policy(sessionID)` no longer takes bus |
| `f5447ae` | `packages/core/src/route-rotate.ts` | `ROTATIONS_PER_CALL=10`, `COOLDOWN_MS=1500`, `ATTEMPT_GAP_MS=2000` |
| `b31cc71` | `install.sh` (~18.8 KB) | rootless-first installer, user-local Node, helpers, router warm-up, systemd units as root |
| `1927333` | `.github/workflows/build-zenducode.yml` | `publish` job added |
| `5d11181` | `README.md` | documents rootless router, API server, config, build, services |
| `0c1c0e8` / `cec4c4a` | `zenducode.mjs` (~88.5 KB) | rootless router (`route-serve`/`route-ensure`/`route-stop`), `api` command, `cmdApi` control-port fix |

---

## 5. Architecture as shipped

### 5.1 Rootless exit router (`zenducode.mjs`)

- Backend: userspace `usque` **v5.0.0** (downloaded on first run into
  `<state>/bin/usque`; `ZENDU_USQUE_BIN` overrides). Each identity is registered with
  `usque -c <cfg> register --accept-tos -n zenducode-<gen>` and served with
  `usque -c <cfg> l4-http-proxy -b 127.0.0.1 -p <privatePort> --system-dns`.
- `route-serve` runs:
  - Node TCP dispatcher on `127.0.0.1:$ZENDU_WARP_PORT` (default **40000**).
  - control HTTP endpoint on `127.0.0.1:$ZENDU_CONTROL_PORT` (default **40001**):
    `GET /status`, `POST /rotate`, `POST /shutdown`.
  - Two identities: active + pre-warmed standby. Rotation retires the active gen, new
    connections go to the standby immediately; old gen drains in-flight connections and is
    reaped after idle / 120 s hard cap; a new standby is warmed.
- State: default non-root `<XDG_STATE>` = `~/.local/state/zenducode` (root `/var/lib/zenducode`).
  - `<state>/router.json`, `<state>/router.log`, `<state>/usque/config-*.json` (newest 8 kept).
  - Config file: `~/.config/zenducode/zenducode.env` (root: `/etc/zenducode/zenducode.env`);
    wrapper exports `ZENDUCODE_ENV`, `ZENDU_ROUTE_CMD=$WRAPPER_SELF`, `ZENDUCODE_NODE`.
- Env knobs in `zenducode.mjs`: `ZENDU_STATE_DIR`, `ZENDU_WARP_PORT`, `ZENDU_CONTROL_PORT`,
  `ZENDU_USQUE_VERSION`, `ZENDU_USQUE_BIN`, `ZENDU_ROUTE_BACKEND`, `ZENDU_MODEL`, `ZENDU_API_PORT`,
  `ZENDU_PASSWORD`, `ZENDU_MAX_PER_HOUR`, `ZENDU_ATTEMPTS`, `ZENDU_WAIT_MS`, `ZENDU_COOLDOWN_MS`,
  and others (see `pick(...)` calls around line 118).
- **Both** the TUI engine and the API server use `ZENDU_PROXY=http://127.0.0.1:40000`, so
  rotation is shared.

### 5.2 Silent rotation in the engine

- `packages/core/src/route-rotate.ts`: rotation command/budget/cooldowns
  (`ROTATIONS_PER_CALL=10`, `COOLDOWN_MS=1500`, `ATTEMPT_GAP_MS=2000`).
- `packages/core/src/session/runner/retry.ts`: on a quota reply calls rotate, waits
  `ATTEMPT_GAP_MS`, re-sends; no `TuiEvent.ToastShow` any more. `/reset` and `/zreset` keep their
  live dialog (explicit user command).

### 5.3 API server (`zenducode-api.mjs`, started by `zenducode api`)

- Flags: `--host`, `--port`, `--model`, `--api-key`.
- Env: `ZENDU_API_HOST`, `ZENDU_API_PORT` (default 4000), `ZENDU_API_KEY`, `ZENDU_API_MODEL`,
  `ZENDU_API_MAX_ROTATIONS` (default 10), `ZENDU_API_UPSTREAM`, `ZENDU_API_UPSTREAM_TIMEOUT_MS`,
  `ZENDU_API_LOG`, `ZENDU_WARP_PORT`, `ZENDU_CONTROL_PORT`, `ZENDU_UPSTREAM`, `ZENDU_UPSTREAM_KEY`,
  `OPENCODE_API_KEY`, `ZENDUCODE_ENV`.
- `cmdApi` in `zenducode.mjs` reads router status and exports both `ZENDU_WARP_PORT` and
  `ZENDU_CONTROL_PORT` for the child (fixes an earlier mismatch when the router fell back to an
  ephemeral proxy port).
- Routes:
  - `GET /`, `GET /health`, `GET /v1/health` → `{status:"ok", service:"zenducode-api", model, endpoints}`
  - `GET /v1/models`, `GET /models`, `GET /v1/models/:id`
  - `POST /v1/chat/completions` (aliases `/chat/completions`) — OpenAI SSE stream + non-stream,
    tool-call translation.
  - `POST /v1/messages` — Anthropic / Claude Code SSE stream + non-stream, tool use translation.
  - `POST /v1/messages/count_tokens` — rough estimate `ceil(chars/4)`.
  - Auth: `Authorization: Bearer <key>` (OpenAI) / `x-api-key` (Anthropic) accepted; enforced only
    when `--api-key` / `ZENDU_API_KEY` is set. CORS + OPTIONS handled.
- Any client model name maps to the pinned default `opencode/deepseek-v4.1-flash-free`
  (override `--model` / `ZENDU_API_MODEL`).
- Upstream: `POST https://opencode.ai/inference/openai/v1/chat/completions`, header
  `Authorization: Bearer public`, `User-Agent: opencode/2.5.1`; requests go through the router
  proxy. On quota/limit reply the API asks the router to rotate (`POST /rotate`), reconnects
  through the fixed proxy port, and retries the upstream call while keeping the client
  connection open.
- Claude Code: `ANTHROPIC_BASE_URL=http://127.0.0.1:4000`, `ANTHROPIC_AUTH_TOKEN=unused`.
  OpenAI SDK: `base_url="http://127.0.0.1:4000/v1"`, `api_key="unused"`.

### 5.4 Installer (`install.sh`)

- One-liner: `curl -fsSL https://raw.githubusercontent.com/ntl1572111-eng/zenducode/main/install.sh | bash`
- Flags: `--tag` (default `v1.0`), `--ref` (default `main`), `--local <path>`, `--token <pat>`,
  `--dir`, `--lib-dir`, `--wrapper`, `--env-dir`, `--state-dir`, `--with-service` (root),
  `--with-warp-cli` (root legacy), `--no-warm`.
- Non-root paths: engine `~/.local/lib/zenducode/bin/zenducode`, helper
  `~/.local/lib/zenducode/zenducode.mjs`, API `~/.local/lib/zenducode/zenducode-api.mjs`,
  wrapper `~/.local/bin/zenducode`, config `~/.config/zenducode/zenducode.env`,
  state `~/.local/state/zenducode`. Root paths: `/opt/zenducode/bin/zenducode`,
  `/usr/local/lib/zenducode`, `/usr/local/bin/zenducode`, `/etc/zenducode/zenducode.env`,
  `/var/lib/zenducode`.
- Auto-downloads Node **v22.14.0** (`node-v22.14.0-linux-{x64,arm64}.tar.gz`) into
  `~/.local/lib/zenducode/node` when `node` is missing or < 18.
- Fetches helpers from `main` (`ZENDUCODE_REF`), engine from release `v1.0` (API asset id or
  direct URL fallback), installs API module, wrapper adds `api|route-ensure|route-stop|route-serve|
  ensure-route|service` dispatch, warms router at end.
- Backs up previous engine as `zenducode.bak.<timestamp>`, leaves config file alone.
- `--with-service` (root) installs `zenducode-router`, `zenducode-api`, `zenducode-web`,
  `zenducode-watch`, `zenducode-service`.

---

## 6. Verified so far (Windows workstation, Node 22)

- `node --check zenducode.mjs` and `node --check zenducode-api.mjs` pass.
- API unit test via exported `testing` helpers passed: model mapping, Anthropic↔OpenAI
  translation, stop reasons, quota detection (`C:\Users\Administrator\AppData\Local\Temp\opencode\api-unit.mjs`).
- End-to-end router test on Windows (state dir `...\Temp\opencode\zc-test-state`, ports
  40700/40701): usque downloaded/registered, `route-ensure` started router, `POST /rotate`
  switched active to standby, an existing CONNECT tunnel stayed alive across rotation, a new
  tunnel got the new IP (`C:\Users\Administrator\AppData\Local\Temp\opencode\zc-route-test.mjs`).
- `zenducode api` started, `/health` and `/v1/models` returned 200; model mapping and
  rotation retry on 429 exercised.
- Upstream free-tier egress on the Windows LAN is rate-limited (`429 FreeUsageLimitError`,
  `Retry-After` ~3700–3900 s, IP-bucketed daily UTC), both direct and through WARP, so a real
  completion body from `deepseek-v4.1-flash-free` was **not** observed yet.

## 7. Not yet verified / next steps on this box (192.168.1.19, aarch64 Debian)

This box has a fresh network identity and is the right place to close the remaining gaps.

1. **CI already verified from Windows**: run 50035712271 succeeded and release `v1.0` holds fresh
   2026-12-17 arm64/x64 assets + `.sha256` (section 3). On this box, confirm the arm64 download
   actually works (`curl -fL` the asset or just run the installer) and check its sha256.
2. **Run `install.sh` as a non-root user** (do not use `--with-service`), because `bash` on
   Windows never executed the script for real:
   ```bash
   bash install.sh
   # expect: engine + zenducode.mjs + zenducode-api.mjs installed under ~/.local,
   # wrapper ~/.local/bin/zenducode, config created, router warmed
   ```
   Note: this box may already have a zenducode install (check `command -v zenducode`,
   `~/.local/lib/zenducode`, `/usr/local/lib/zenducode`, `/opt/zenducode`, `/etc/zenducode`,
   `~/.config/zenducode`). Re-running the installer backs up the old engine and keeps config.
   Fix any bash/portability/arm64 issues found and push.
3. **Router checks**:
   ```bash
   zenducode route-ensure
   zenducode status
   curl -s http://127.0.0.1:40001/status
   curl -x http://127.0.0.1:40000 https://www.cloudflare.com/cdn-cgi/trace | grep -E 'ip=|warp='
   zenducode route --quiet
   curl -x http://127.0.0.1:40000 https://www.cloudflare.com/cdn-cgi/trace | grep -E 'ip=|warp='
   ```
   Expect `warp=on`, different `ip=` after `route --quiet`, no error text.
4. **API server checks**:
   ```bash
   zenducode api --port 4000 &
   curl -s http://127.0.0.1:4000/health
   curl -s http://127.0.0.1:4000/v1/models
   curl -sN http://127.0.0.1:4000/v1/chat/completions \
     -H 'content-type: application/json' \
     -d '{"model":"anything","messages":[{"role":"user","content":"reply with ok"}],"stream":true}'
   curl -s http://127.0.0.1:4000/v1/messages \
     -H 'content-type: application/json' -H 'anthropic-version: 2023-06-01' \
     -d '{"model":"anything","max_tokens":64,"messages":[{"role":"user","content":"reply with ok"}]}'
   ```
   Verify real assistant text and tool-call shapes for both formats. Watch router log
   `<state>/router.log` during a forced rotation (`curl -X POST http://127.0.0.1:40001/rotate` or
   `zenducode reset --force-rotate`) to confirm the open client request still completes.
5. **TUI/engine silent rotation**: drive the TUI or `zenducode run "..."` until the free-tier limit
   is hit (or simulate a 429 path) and confirm no toast/retry row appears and the call completes
   after rotation.
6. **Claude Code**: with `zenducode api` running,
   `ANTHROPIC_BASE_URL=http://127.0.0.1:4000 ANTHROPIC_AUTH_TOKEN=unused claude -p "hi"` if the
   CLI is installed.
7. Report remaining bugs with exact log lines and push fixes to `main`; re-run the build
   workflow when engine/Rust/TS code changes (helper `zenducode.mjs` / `zenducode-api.mjs` /
   `install.sh` changes do **not** need a rebuild: installer fetches them from `main`).

---

## 8. Known environment notes

- Windows workstation has Node 22, `curl.exe`, PuTTY `plink`/`pscp`, OpenSSH client; no `git`,
  no `bun`, no `bash`. Source edits were pushed with the Contents API.
- Local test processes on the Windows box may still be running when this handoff was written:
  router PID 17164 (state `...\Temp\opencode\zc-test-state`, ports 40700/40701) and API node
  PID 2372 on port 40710. Stop with `ZENDU_STATE_DIR=...\zc-test-state node zenducode.mjs
  route-stop` / `Stop-Process -Id 2372`; delete `zc-test-state` afterwards.
- Access from Windows to 192.168.1.19 at handoff time: TCP 22 (auth as `root` accepted, but every
  SSH session/exec/sftp/forward channel hangs after "Opening main session channel") and TCP 4096
  (OpenCode/​zenducode web server; `/api/*` returns 401, Basic user `opencode`, password not
  known; full 1–65535 scan showed no other open ports). That is why this handoff lives in the
  repo and locally at `C:\Users\Administrator\Documents\Default Project\HANDOFF.md`.
- Host key of this box: `SHA256:eqxpDBr/GtO19jE8jlRwNaY2YiqOj2NUsh/rQZIumMc` (same key as the box
  previously at 192.168.1.14 — DHCP likely reassigned the address).
- Upstream gateway: `https://opencode.ai/inference/openai/v1/chat/completions`, model
  `opencode/deepseek-v4.1-flash-free` (`deepseek-v4.1-flash-free` on the wire), header
  `Authorization: Bearer public`, `User-Agent: opencode/2.5.1`. Free tier is IP-bucketed per UTC
  day; a 429 carries `FreeUsageLimitError` and `Retry-After`.

## 9. Constraints to keep

- No root required for anything in the default path; same route for TUI and API; rotation silent
  to the user; one-line install; both archs built by CI; no bogus update prompt; embedded web UI;
  API must stay drop-in for OpenAI SDK and Claude Code/Anthropic clients.

## 10. Queue router upgrade (2026-12-17, this pass)

- `zenducode.mjs` now runs a FIFO clean-exit queue on the same fixed front port
  (`ZENDU_WARP_PORT`, default 40000) with HTTP control on `+1` (40001). `ZENDU_QUEUE_SIZE`
  (default 4) pre-warmed exits are kept ready; provisioning runs `ZENDU_QUEUE_CONCURRENCY`
  (default 3) at a time. Each candidate is a fresh `usque` registration verified via
  `/cdn-cgi/trace` (`warp=on`) and an IP not already spent/active/queued. `ZENDU_QUEUE_PROBE`
  defaults to `0` (trace-based freshness, no quota spent); set `1` to add a 1-token upstream
  probe per candidate.
- Front proxy queues client connections when no clean exit is ready (wait up to
  `ZENDU_QUEUE_WAIT_MS`, default 600000) and releases them as soon as one lands; no 503s.
- Rotation retires the active exit, switches new connections to the next queued exit instantly,
  and lets in-flight connections drain on the old backend (`ZENDU_QUEUE_DRAIN_MS`, default
  120000) before reaping and refilling its slot. Dead active exits are replaced automatically.
- `zenducode-api.mjs`: rotation calls coalesce and are generation-aware (a request only rotates
  the exit it actually failed on), `ZENDU_API_MAX_ROTATIONS` default 100, connect timeout
  600s; streaming/non-streaming OpenAI and Anthropic endpoints retry the same request on the
  fresh exit before any bytes reach the client.
- Engine: `ROTATIONS_PER_CALL=100`, route command timeout 600s, cooldown 1s, attempt gap 500ms,
  settle delay 50ms; rotated retries remain silent (no toast/retry row).
- Model check: upstream `/v1/models` lists `deepseek-v4.1-flash-free` as **DeepSeek V4.1 Flash
  1214 Free** (`canonical_id: deepseek/deepseek-v4.1-flash-1214`); API maps any client alias
  (`deepseek/deepseek-v4.1-flash-1214`, `deepseek-v4.1-flash-1214`, claude/gpt names) onto the
  wire id `deepseek-v4.1-flash-free`.
- Verified locally: queue provision/refill, `/rotate` keeps an already-open tunnel on the old
  exit while new tunnels use the new IP, active usque kill auto-swaps in ~2s, and a mock upstream
  confirmed two parallel streaming API requests survive one 429 rotation and both complete.

## 11. Windows x64 build + rootless install (2026-12-18)

- CI now builds `windows-x64` alongside `linux-x64`/`linux-arm64` from the same ubuntu job
  (`OPENCODE_TARGET=windows-x64`), packages `zenducode-windows-x64.exe`, and runs it on a
  `windows-latest` smoke job (`--version`) before publishing to release `v1.0`. Linux x64 also
  gets an `--version` smoke step on the ubuntu runner.
- `install.ps1` is the no-admin Windows installer: engine under `%LOCALAPPDATA%\zenducode\bin`,
  helpers under `...\lib`, state under `...\state`, config under `%APPDATA%\zenducode`, wrapper
  `zenducode.cmd` added to the per-user PATH only. Node 18+ is downloaded as a user-local zip if
  missing. No service, driver, firewall rule, or elevation.
- `zenducode-win-wrapper.mjs` mirrors the Linux wrapper: helper commands go to
  `node zenducode.mjs ...`; engine commands receive the route env (`HTTP(S)_PROXY` on
  `127.0.0.1:ZENDU_WARP_PORT`, `NO_PROXY` for localhost) and the pinned model.
- Engine route rotation on Windows uses `ZENDU_ROUTE_SCRIPT` (helper path) with
  `ZENDU_ROUTE_ARGS="route --quiet"`, spawned by the same Node binary; this avoids `.cmd`
  spawn quirks and paths with spaces. Linux keeps `ZENDU_ROUTE_CMD` as before.
- API verified on the latest helper against a mock upstream: `/v1/models` lists the current free
  models (`deepseek-v4.1-flash-free`, `big-pickle`, `mimo-v2.6-flash-free`), OpenAI streaming and
  Anthropic `/v1/messages` both survive a 429 + one route rotation and return complete responses.
  Latest `zenducode-linux-x64` release asset matches its `.sha256` and contains the embedded web
  archive; x64 execution smoke runs in CI on the ubuntu x64 runner.

## 12. Control plane embedded in the executable (2026-12-20)

- `zenducode.mjs` and `zenducode-api.mjs` moved into `packages/cli/src/zendu/helper.mjs` and
  `packages/cli/src/zendu/api.mjs`. `packages/cli/src/zendu/entry.ts` intercepts helper/control
  commands (`route*`, `api`, `status`, `ip`, `doctor`, `reset`, `web`, `watch`, `pair`, `service`,
  ...) in `packages/cli/src/index.ts` before the engine Effect runtime starts, and for engine
  commands that talk to the model it applies the route env and starts the router in the
  background (`prepareEngine`, `waitReady: false`).
- Embedded children (`route-serve`, `reset --detach`, `api`, `web`) spawn `process.execPath`
  itself, so a single binary is the whole host surface. `ZENDU_ROUTE_CMD` defaults to the exe and
  `route-rotate.ts` now reads the route command env at call time. `api <flags>` starts the API
  server; `api <operation>` stays the engine's raw API command.
- Fixes while embedding: shared `ensureUsque` download promise (cold-start slot race),
  `cmdWeb` process fallback when no systemd unit exists, `route-serve` binds immediately and
  provisions in background, `route-ensure --no-wait`, API follows router ports reported by
  `/status`, API rotate timeout 660s.
- `install.sh` / `install.ps1` are exe-only (no Node.js download, no helper files,
  `zenducode-win-wrapper.mjs` removed). Wrapper only loads the env file and execs the engine.
- Verified with a local Bun-compiled binary: `env`, `api --help`, `run` env injection,
  background router fill (queue=2), `status`, `route --quiet`, `route-stop`, and API
  models/OpenAI/Anthropic/429-rotate against a mock upstream. Router queue/rotate/kill-usque
  behavior re-verified on the box with real `usque`.

## 13. Quota/router/API/rootless fixes (2026-12-24)

- Router (`helper.mjs`): API/CLI `POST /quota` reports update displayed quota but no longer
  drive the pool dry streak, provisioning cooldown, or standby validity; only router probe
  sources do. `/status` now exposes `queue` entries with `verifiedAt`/`clean`, `pool` dry and
  register-backoff fields, and `quota`/`standby` details. `verifiedAt` is persisted across
  router restarts; adopted/stale queue entries report `clean:false` and are re-probed (or
  dropped) in the background instead of being advertised to the API as clean standby.
- Registration throttling (Cloudflare 1015, HTTP 429, non-JSON register errors) gets a shared
  exponential backoff (15s doubling, capped 300s, concurrency reduced to 1) instead of a tight
  2.5s registration loop. Dry pool probe cooldowns remain bounded by `ZENDU_QUOTA_RECHECK_MS`.
  Registration concurrency also stays at 1 while the pool is reporting dry, so a dry window
  does not burn a whole batch of fresh exits on every probe cooldown.
- Long-idle queued exits (`helper.mjs`): cheap Cloudflare trace health checks every
  `ZENDU_QUEUE_HEALTH_MS` (default 30s, no upstream quota spent) for queued and active exits;
  two consecutive failures or an exit-IP change drop a standby (or rotate a dead active) and
  refill. Quota is not re-probed on a timer while queued (avoids burning the free daily
  request bucket); when an idle standby older than `ZENDU_QUEUE_VERIFY_TTL_MS` is picked for
  activation, `nodeStillClean` probes its own quota once and drops it if spent. `/status`
  `clean`/`standby`/`cleanQueueSize` reflect health-confirmed usable standby entries;
  per-entry `healthy`/`quotaFresh`/`healthAt` are exposed. Startup no longer promotes an
  adopted queue entry blindly and drops legacy unverified queue entries for refill.
- `waitIpChange` respects its deadline and sleeps at most the remaining time; smoke-reset now
  finishes in ~1.2s instead of timing out at 12s (also avoids touching a host `warp-cli`).
- Rootless/Windows: `killEngines` uses `taskkill` on Windows; usque extraction falls back to
  PowerShell `Expand-Archive`; `diskFree` checks the state-volume root; `doctor` probes web/API
  ports instead of assuming systemd/`ss`.
- API (`api.mjs`): 429s rotate immediately to a confirmed clean standby and retry, bounded per
  request (`ZENDU_API_DRY_ROTATIONS`, default 3 on long retry-after windows), otherwise hold in
  `waitForQuota` and wake on alive/clean standby/new window; unknown legacy status fields never
  count as alive; client aborts cancel holds and shared rotations; requests arriving while the
  router has no active exit (cold start or pool-wide dry) hold instead of timing out on the
  front port; chunked/length response truncation, TLS SNI for IP hosts, IPv4/IPv6 hosts and
  body limits hardened.
- Installers (`install.sh`, `install.ps1`): fixed `--help` flag truncation and stray `# #`
  headers/comments, corrected `ZENDU_QUEUE_PROBE` comment, and made router warm-up non-blocking
  (`route-ensure --no-wait`) so a dry pool never stalls install.
- Tests: `scripts/smoke-api.mjs` expanded (925+ lines), `scripts/smoke-reset.mjs` hermetic,
  new `scripts/smoke-router.mjs` unit checks; workflow runs all three on Linux and Windows.

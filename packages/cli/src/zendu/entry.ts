/**
 * Embedded ZenduCode control plane.
 *
 * The engine executable carries the route router (usque queue), the OpenAI/Anthropic API server,
 * the watcher and the host helpers, so a single binary works without Node or sidecar scripts.
 * Commands owned by the control plane are intercepted here before the engine CLI starts; engine
 * commands that talk to the model get the local route environment applied in-process.
 */

type HelperModule = {
  main: (argv: string[]) => Promise<number>
  prepareEngine: () => Promise<{ model: string; proxy: string }>
}

const HELPER_COMMANDS = new Set([
  "route",
  "route-serve",
  "route-ensure",
  "ensure-route",
  "route-stop",
  "reset",
  "status",
  "ip",
  "probe",
  "quota",
  "doctor",
  "warp",
  "tunnel",
  "pair",
  "web",
  "watch",
  "history",
  "clean",
  "env",
  "settings",
  "jailbreak",
  "prompt",
  "theme",
  "install",
  "logo",
  "banner",
])

function isHelper(argv: readonly string[]) {
  const cmd = argv[0] ?? ""
  if (!cmd) return false
  if (cmd === "help" || cmd === "--help" || cmd === "-h") return true
  if (cmd === "api") {
    // `api` with flags only (or bare) starts the local API server; `api <operation>` stays the
    // engine's raw API request command.
    const next = argv[1]
    return next === undefined || next.startsWith("-")
  }
  return HELPER_COMMANDS.has(cmd)
}

function engineNeedsRoute(argv: readonly string[]) {
  const cmd = argv[0] ?? ""
  if (cmd === "") return true
  if (cmd === "run" || cmd === "mini" || cmd === "serve" || cmd === "acp") return true
  if (cmd === "service") return argv[1] === "start" || argv[1] === "restart"
  return false
}

function hasModelFlag(argv: readonly string[]) {
  return argv.some((arg) => arg === "--model" || arg === "-m" || arg.startsWith("--model=") || arg.startsWith("-m="))
}

async function loadHelper(): Promise<HelperModule> {
  process.env.ZENDU_EMBEDDED = "1"
  // @ts-ignore - plain ESM module bundled by Bun
  return (await import("./helper.mjs")) as HelperModule
}

export async function maybeRunHelper(argv: readonly string[]): Promise<number | undefined> {
  if (isHelper(argv)) {
    const helper = await loadHelper()
    return await helper.main([...argv])
  }
  if (engineNeedsRoute(argv)) {
    const helper = await loadHelper()
    let model: string | undefined
    try {
      model = (await helper.prepareEngine()).model
    } catch {}
    const cmd = argv[0] ?? ""
    if ((cmd === "run" || cmd === "mini") && model && !hasModelFlag(argv)) {
      const args = [...argv, "--model", model]
      process.argv.splice(2, process.argv.length - 2, ...args)
    }
  }
  return undefined
}

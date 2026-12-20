// Dev launcher. Installed binaries embed this module directly in the engine executable.
export * from "./packages/cli/src/zendu/api.mjs";
import { runApi } from "./packages/cli/src/zendu/api.mjs";
if (import.meta.url === `file://${process.argv[1]}`) process.exit((await runApi(process.argv.slice(2))) || 0);

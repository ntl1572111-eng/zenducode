#!/usr/bin/env node
// Dev launcher. Installed binaries embed this module directly in the engine executable.
import { main } from "./packages/cli/src/zendu/helper.mjs";
process.exit((await main(process.argv.slice(2))) || 0);

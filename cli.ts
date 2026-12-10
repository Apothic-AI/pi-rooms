#!/usr/bin/env node
/**
 * Executable entry point for non-pi consumers (a wrapper, a Go core, a shell).
 *
 *   node cli.ts whoami
 *   node cli.ts read inbox --claim
 *
 * The logic lives in `src/cli.ts` so it can be embedded and tested; this file only
 * maps the process onto it. Node >= 22.18 strips the TypeScript natively, which is
 * the same interpreter the package's own tests use — there is no build step and no
 * second copy of the store format.
 */
import { runCli } from "./src/cli.ts";

try {
  process.exitCode = await runCli(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`pi-rooms: ${(error as Error)?.stack ?? String(error)}\n`);
  // A crash is a store-side failure from the caller's point of view: the command
  // could not be answered. Usage errors never reach here (runCli maps them).
  process.exitCode = 4;
}

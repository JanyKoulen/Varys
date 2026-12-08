#!/usr/bin/env node
import module from "node:module";

// Agents' hooks start `varys` around every turn, so Node keeps the compiled code on disk and the
// next start skips compiling it. Older Node 22 releases lack this and simply compile as before.
module.enableCompileCache?.();
// Loaded after the cache is on, so the cache covers it and everything it imports.
const { run } = await import("./run.js");

process.exitCode = await run(process.argv.slice(2), {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
});

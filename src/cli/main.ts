#!/usr/bin/env node
import { run, terminalOutput } from "./run.js";

process.exitCode = await run(process.argv.slice(2), terminalOutput(process.stdout, process.stderr));

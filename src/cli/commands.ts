import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { VarysPaths } from "../core/paths.js";
import { parseDuration } from "../routines/duration.js";
import { loadRoutines } from "../routines/load.js";
import { type ControlClient, ControlError } from "./control-client.js";
import { notificationMessage } from "./notify.js";

export interface Output {
  out: (line: string) => void;
  err: (line: string) => void;
}

export interface CommandContext {
  output: Output;
  paths: VarysPaths;
  client: ControlClient;
  env: NodeJS.ProcessEnv;
  /** Resolves with everything on stdin, or an empty string if nothing arrives quickly. */
  readStdin: () => Promise<string>;
  now?: () => Date;
}

type Command = (args: string[], context: CommandContext) => Promise<number>;

function fail(output: Output, error: unknown): number {
  output.err(error instanceof Error ? error.message : String(error));
  return 1;
}

const say: Command = async (args, { output, client }) => {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { device: { type: "string" } },
  });
  const text = positionals.join(" ").trim();
  if (text === "") {
    output.err("Usage: varys say [--device <id>] <text>");
    return 2;
  }
  try {
    await client.say({ text, ...(values.device ? { deviceId: values.device } : {}) });
    return 0;
  } catch (error) {
    return fail(output, error);
  }
};

const look: Command = async (args, { output, client, paths, now }) => {
  const { values } = parseArgs({
    args,
    options: { device: { type: "string" }, out: { type: "string" } },
  });
  try {
    const jpeg = await client.look(values.device ? { deviceId: values.device } : {});
    const time = (now ?? (() => new Date()))().getTime();
    const file = values.out ?? join(paths.frames, `look-${time}.jpg`);
    if (values.out === undefined) {
      await mkdir(paths.frames, { recursive: true });
    }
    await writeFile(file, jpeg, { mode: 0o600 });
    output.out(file);
    return 0;
  } catch (error) {
    return fail(output, error);
  }
};

const ask: Command = async (args, { output, client }) => {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { device: { type: "string" }, from: { type: "string" }, timeout: { type: "string" } },
  });
  const question = positionals.join(" ").trim();
  const timeoutMs = values.timeout === undefined ? 60_000 : parseDuration(values.timeout);
  if (question === "" || timeoutMs === undefined) {
    output.err("Usage: varys ask [--device <id>] [--from <name>] [--timeout 60s] <question>");
    return 2;
  }
  try {
    const answer = await client.ask({
      question,
      timeoutMs,
      ...(values.device ? { deviceId: values.device } : {}),
      ...(values.from ? { from: values.from } : {}),
    });
    output.out(answer);
    return 0;
  } catch (error) {
    return fail(output, error);
  }
};

/**
 * Called from Claude Code and Codex hooks. It must never block or fail the user's session, so
 * it always prints `{}` (Codex expects JSON from hooks) and exits 0.
 */
const notify: Command = async (args, { output, client, env, readStdin }) => {
  try {
    if (env.VARYS_RUN !== undefined) {
      // A run Varys started itself; announcing it would talk back to Varys.
      return 0;
    }
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { source: { type: "string" } },
    });
    // Codex's `notify` setting passes the payload as the last argument; hooks use stdin.
    const raw = positionals.at(-1) ?? (await readStdin());
    const source = values.source ?? "agent";
    const message = notificationMessage(source, JSON.parse(raw || "null"));
    if (message !== undefined) {
      await client.notify({ source, message });
    }
  } catch (error) {
    if (!(error instanceof ControlError) && !(error instanceof SyntaxError)) {
      output.err(`varys notify: ${error instanceof Error ? error.message : String(error)}`);
    }
  } finally {
    output.out("{}");
  }
  return 0;
};

const reset: Command = async (_args, { output, client }) => {
  try {
    await client.reset();
    output.out("Started fresh: the next request begins a new conversation.");
    return 0;
  } catch (error) {
    return fail(output, error);
  }
};

const check: Command = async (args, { output, paths }) => {
  const folder = args[0] ?? paths.routines;
  const { routines, problems } = await loadRoutines(folder);
  for (const problem of problems) {
    output.err(`${problem.file}:`);
    for (const error of problem.errors) {
      output.err(`  - ${error}`);
    }
  }
  const count = `${routines.length} routine${routines.length === 1 ? "" : "s"}`;
  if (problems.length > 0) {
    output.err(`${count} OK, ${problems.length} with problems.`);
    return 1;
  }
  output.out(`${count} OK.`);
  return 0;
};

const setupCommand: Command = async (args, { output, paths, env }) => {
  // Loaded on demand: it pulls in the native model runtimes, which hooks like `notify` must not wait for.
  const { parseSetupArgs, setup } = await import("./setup.js");
  return setup(parseSetupArgs(args), { paths, output, env });
};

const startCommand: Command = async (args, { output, paths, env }) => {
  const { parseStartArgs, start } = await import("./start.js");
  return start(parseStartArgs(args), { paths, output, env });
};

const hooksCommand: Command = async (args, { output, env }) => {
  const { defaultCliCommand } = await import("./setup.js");
  const { hookLocations, hookStatus, updateHooks } = await import("./hooks.js");
  const locations = hookLocations(env);
  switch (args[0]) {
    case "install":
      return (await updateHooks({ locations, cli: defaultCliCommand(), say: output.out })) === 0
        ? 0
        : 1;
    case "remove":
      return (await updateHooks({ locations, say: output.out })) === 0 ? 0 : 1;
    case "status":
    case undefined: {
      const status = await hookStatus(locations);
      output.out(`Claude Code hooks: ${status.claude ? "installed" : "not installed"}`);
      output.out(`Codex notifications: ${status.codex ? "installed" : "not installed"}`);
      return 0;
    }
    default:
      output.err("Usage: varys hooks [install | remove | status]");
      return 2;
  }
};

export const commands: Record<string, Command> = {
  hooks: hooksCommand,
  start: startCommand,
  say,
  look,
  ask,
  notify,
  reset,
  check,
  setup: setupCommand,
};

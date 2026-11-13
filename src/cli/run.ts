import { readFileSync } from "node:fs";
import { loadAgentKinds } from "../app/config.js";
import { createControlClient } from "../control/control-client.js";
import type { Output } from "../core/output.js";
import { varysPaths } from "../core/paths.js";
import { errorMessage } from "../core/unknown.js";
import { serveMcp } from "../mcp/server.js";
import { type CommandContext, commands } from "./commands.js";
import { closestCommand, helpFor, usage } from "./help.js";

export function readVersion(): string {
  const manifest: unknown = JSON.parse(
    readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
  );
  if (
    typeof manifest !== "object" ||
    manifest === null ||
    !("version" in manifest) ||
    typeof manifest.version !== "string"
  ) {
    throw new Error("package.json has no version");
  }
  return manifest.version;
}

export function readStdin(timeoutMs = 1000): Promise<string> {
  if (process.stdin.isTTY) {
    return Promise.resolve("");
  }
  return new Promise((resolve) => {
    let data = "";
    const done = () => {
      clearTimeout(timer);
      process.stdin.removeAllListeners("data").removeAllListeners("end");
      process.stdin.pause();
      resolve(data);
    };
    const timer = setTimeout(done, timeoutMs);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      data += chunk;
    });
    process.stdin.on("end", done);
  });
}

export function defaultContext(output: Output): CommandContext {
  const paths = varysPaths();
  return {
    output,
    paths,
    client: createControlClient(paths),
    env: process.env,
    readStdin,
    interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
  };
}

/** `-h` or `--help` anywhere among a command's options, before a `--` ends them. */
function asksForHelp(args: readonly string[]): boolean {
  const end = args.indexOf("--");
  return (end === -1 ? args : args.slice(0, end)).some((arg) => arg === "--help" || arg === "-h");
}

function unknownCommand(typed: string): string {
  const meant = closestCommand(typed);
  return [
    `Unknown command: ${typed}`,
    ...(meant === undefined ? [] : [`Did you mean \`varys ${meant}\`?`]),
    "`varys --help` says what Varys is and lists every command.",
  ].join("\n");
}

function printHelp(name: string, output: Output): number {
  const help = helpFor(name);
  if (help === undefined) {
    output.err(unknownCommand(name));
    return 1;
  }
  output.out(help);
  return 0;
}

export async function run(
  args: readonly string[],
  output: Output,
  context: CommandContext = defaultContext(output),
): Promise<number> {
  const [first, ...rest] = args;
  // In a terminal, `varys` alone (or with view options such as --verbose) opens the live view.
  const viewing =
    context.interactive === true &&
    (first === undefined || first === "--verbose" || first === "--port");
  if (viewing && commands.view !== undefined) {
    return commands.view([...args], { ...context, output });
  }
  if (first === "help" && rest[0] !== undefined) {
    return printHelp(rest[0], output);
  }
  if (first === undefined || first === "--help" || first === "-h" || first === "help") {
    output.out(usage());
    return 0;
  }
  if (first !== undefined && asksForHelp(rest)) {
    return printHelp(first, output);
  }
  if (first === "--version" || first === "-v") {
    output.out(readVersion());
    return 0;
  }
  if (first === "mcp") {
    await serveMcp({
      client: context.client,
      version: readVersion(),
      kinds: await loadAgentKinds(context.paths.config),
      // Varys's own runs don't take messages; they already work for the user's request.
      inbox: context.env.VARYS_RUN === undefined,
      // A routine that emits could set itself off again and again.
      canEmit: context.env.VARYS_RUN === undefined,
      // Varys's own runs keep its tools loaded: the "alwaysLoad" in the config Varys passes is
      // not enough when the user registered the server under the same name without it.
      alwaysLoad: context.env.VARYS_RUN !== undefined,
    });
    return 0;
  }
  const command = commands[first];
  if (command === undefined) {
    output.err(unknownCommand(first));
    return 1;
  }
  try {
    return await command(rest, { ...context, output });
  } catch (error) {
    output.err(errorMessage(error));
    return 2;
  }
}

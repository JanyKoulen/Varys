import { createControlClient } from "../control/control-client.js";
import { type Output, UsageError } from "../core/output.js";
import { varysPaths } from "../core/paths.js";
import { closestName } from "../core/spelling.js";
import { errorCode, errorMessage, isRecord } from "../core/unknown.js";
import { ConfigError } from "../setup/config-error.js";
import { type Command, type CommandContext, failureLines } from "./command.js";
import { loadCommand } from "./commands/index.js";
import { closestCommand, helpFor, usage } from "./help.js";
import { readVersion } from "./version.js";
import { withoutControls } from "./view/text.js";

function readStdin(timeoutMs = 1000): Promise<string> {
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

/**
 * Lines written to the terminal, or to whatever reads Varys's output. Once that reader is gone,
 * e.g. `head` in `varys trace | head`, a write fails with EPIPE, which Node raises where nothing
 * can catch it: the rest goes nowhere instead of ending the command, or a running Varys, with a
 * stack trace.
 */
export function terminalOutput(
  stdout: NodeJS.WritableStream,
  stderr: NodeJS.WritableStream,
): Output {
  stdout.on("error", () => {});
  stderr.on("error", () => {});
  return {
    out: (line) => stdout.write(`${line}\n`),
    err: (line) => stderr.write(`${line}\n`),
  };
}

function defaultContext(output: Output): CommandContext {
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

async function printHelp(name: string, output: Output): Promise<number> {
  const help = await helpFor(name);
  if (help === undefined) {
    output.err(unknownCommand(name));
    return 1;
  }
  output.out(help);
  return 0;
}

/**
 * Runs `varys` with these words: a command, help or the version. Resolves with the exit code:
 * 0 when it worked, 1 when something went wrong, 2 when the command was called wrongly (and
 * it then says where its help is).
 */
export async function run(
  args: readonly string[],
  terminal: Output,
  context: CommandContext = defaultContext(terminal),
): Promise<number> {
  // Commands print what agents and devices sent, such as `varys start`'s log and the trace, and a
  // control code in it would reach the terminal, where it could clear the screen or set the clipboard.
  const output: Output = {
    out: (line) => terminal.out(withoutControls(line)),
    err: (line) => terminal.err(withoutControls(line)),
  };
  const [first, ...rest] = args;
  // In a terminal, `varys` alone (or with view options such as --verbose) opens the live view.
  const viewing =
    context.interactive === true &&
    (first === undefined || first === "--verbose" || first === "--port");
  if (viewing) return runCommand("view", [...args], { ...context, output });
  if (first === "help" && rest[0] !== undefined) {
    return printHelp(rest[0], output);
  }
  if (first === undefined || first === "--help" || first === "-h" || first === "help") {
    output.out(await usage());
    return 0;
  }
  if (asksForHelp(rest)) {
    return printHelp(first, output);
  }
  if (first === "--version" || first === "-v") {
    output.out(readVersion());
    return 0;
  }
  return runCommand(first, rest, { ...context, output });
}

async function runCommand(name: string, args: string[], context: CommandContext): Promise<number> {
  const command = await loadCommand(name);
  if (command === undefined) {
    context.output.err(unknownCommand(name));
    return 1;
  }
  try {
    return await command.run(args, context);
  } catch (error) {
    const mistake = optionMistake(error, name, command);
    for (const line of mistake === undefined ? failureLines(error) : [mistake]) {
      context.output.err(line);
    }
    if (error instanceof ConfigError) {
      // The file's problems alone don't say where it is or what to do once it is fixed.
      context.output.err(
        `Fix that in ${context.paths.config}, then run \`varys ${name}\` again. \`varys doctor\` checks the whole file.`,
      );
    }
    if (!calledWrongly(error)) return 1;
    context.output.err(`\`varys ${name} --help\` shows how to use it.`);
    return 2;
  }
}

/** The error says the command was called wrongly, not that something went wrong in it. */
function calledWrongly(error: unknown): boolean {
  if (error instanceof UsageError) return true;
  // What node:util's parseArgs throws for an option a command doesn't have, or one without
  // its value, e.g. ERR_PARSE_ARGS_UNKNOWN_OPTION.
  return (
    isRecord(error) && typeof error.code === "string" && error.code.startsWith("ERR_PARSE_ARGS_")
  );
}

/** The options a command's help names, such as `--device` from "--device <id>". */
function optionsOf(command: Command): string[] {
  const named = command.help.flatMap((entry) => [
    entry.args ?? "",
    ...(entry.options ?? []).map(([flag]) => flag),
  ]);
  return [...new Set(named.join(" ").match(/--[a-z][\w-]*/gi) ?? [])];
}

/**
 * Node's parseArgs errors in plain words, with the option the user most likely meant, as git
 * and cargo answer a mistyped flag with "did you mean". Node's own words speak of positional
 * arguments and `<value>`, and point to a fix (quoting the option after `--`) that is rarely
 * the one wanted. Undefined for any other error.
 */
function optionMistake(error: unknown, name: string, command: Command): string | undefined {
  const message = errorMessage(error);
  const option = /'(-[^' ]+)/.exec(message)?.[1];
  switch (errorCode(error)) {
    case "ERR_PARSE_ARGS_UNKNOWN_OPTION": {
      if (option === undefined) return undefined;
      const known = optionsOf(command);
      const meant = closestName(
        option.replace(/^-+/, ""),
        known.map((flag) => flag.slice(2)),
      );
      return [
        `\`varys ${name}\` has no ${option} option.`,
        ...(meant === undefined ? [] : [`Did you mean --${meant}?`]),
      ].join(" ");
    }
    case "ERR_PARSE_ARGS_INVALID_OPTION_VALUE":
      if (option === undefined) return undefined;
      return message.includes("does not take an argument")
        ? `${option} is on or off: it takes no value after it.`
        : `${option} needs a value after it.`;
    case "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL": {
      const word = /'([^']*)'/.exec(message)?.[1] ?? "";
      return `\`varys ${name}\` takes no words after it, only options, but got "${word}".`;
    }
    default:
      return undefined;
  }
}

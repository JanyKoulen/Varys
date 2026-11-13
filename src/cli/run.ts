import { readFileSync } from "node:fs";
import { loadAgentKinds } from "../app/config.js";
import { createControlClient } from "../control/control-client.js";
import { varysPaths } from "../core/paths.js";
import { serveMcp } from "../mcp/server.js";
import { type CommandContext, commands, type Output } from "./commands.js";

export type { Output } from "./commands.js";

const usage = `Usage: varys [<command>] [options]

\`varys\` alone, in a terminal, opens the live view: your agents and sessions, routines,
devices by place, what the camera sees, and step by step what Varys sends to agents and
what comes back. It starts Varys if it isn't running (--verbose, --port as for start).
On a computer that isn't set up yet, it runs the guided setup first.

Commands:
  view                Open the live view (what \`varys\` alone does in a terminal)
  setup               Guided setup in a terminal: connect your agents, pick the voice,
                      add the OpenAI key; with options or without a terminal, create
                      ~/.varys, download local models, connect your agents and
                      check it all (--local for on-device voices, --agent codex,
                      --agent none for no agent of Varys's own, --skip-models)
  doctor              Check each piece of the setup and print a fix for anything wrong
  permissions         On a Mac, see and turn on what Varys's chats may do in your apps:
                      Accessibility, Automation, Screen Recording, Full Disk Access
  start               Run Varys: console, phones, cameras, "Hey Varys" and routines
                      (--port 8443, --verbose to also show the trace in the terminal)
  use [<role> <device>]
                      Pick the microphone, camera or speaker from any device, e.g.
                      \`varys use camera phone\`; \`auto\` lets Varys pick (--place <place>)
  say <text>          Say something through Varys's speaker
  look [--photo]      Save the current camera frame and print its path; --photo takes a
                      full-quality photo into ~/Pictures/Varys
  now [--place <place>]
                      What Varys senses right now: who is in view, what the microphone
                      hears, the last minute and whether a conversation is open
  watch <duration> [--frames 4] [--place <place>]
                      Watch for a while, e.g. 3m, then print what happened and save the
                      frames that differ most, printing their paths
  ask <question>      Ask out loud and print the spoken answer
  tell [--to <session>] <words>
                      Pass words to a running Claude Code session, as "tell <session> …"
                      does by voice; its answer is said out loud
  notify              Announce an agent hook event (reads the hook payload on stdin)
  approve             Claude Code's PermissionRequest and PermissionDenied hook: ask
                      "Allow?" out loud and answer the prompt, or let Claude retry a step
                      auto mode stopped (reads the hook payload on stdin)
  allowed             Claude Code's PreToolUse hook: let that retry run once, when the
                      user said yes out loud (reads the hook payload on stdin)
  emit <event> [data] Send a custom event to routines with a matching on: <event>
  when [<event> --say <line>] [--place <place>] [--within 2h]
                      Wait once for an event, such as doorbell or person_entered, and
                      say the line when it happens; alone, list what Varys waits for
  learn [voice|face]  Learn your voice from a few sentences, or your face from a few
                      seconds at the camera, in place of what Varys learned before;
                      alone, both (--place <place>). Varys must be running
  agents [rename <agent> <name>]
                      List open agent sessions and what each is doing, or rename one
  reset               Start fresh: end open conversations and forget the agent's context
  today [--print]     Open today's conversation with Varys: the chat itself in the Claude
                      app, or else a copy in Claude Code to read and ask about; --print
                      shows the link or command instead
  pair                A one-time code to pair a device without a browser, such as a
                      small board, with where it connects (see docs/devices.md)
  trace [--all] [--private]
                      Print the last conversation from today's trace: what was heard,
                      what the agent was asked, each tool it used and what it answered;
                      your profile and the words Varys ignored are left out, so it can
                      be shared, unless you add --private
  trace --timing      How fast Varys answered over the last week: each step of a reply,
                      from when you stopped talking; add --since-start for only since
                      Varys last started, e.g. after an update
  hooks [install|remove|status]
                      Manage the Claude Code and Codex hooks that call \`varys notify\`
                      and \`varys approve\`
  check [folder]      Check routine files for problems
  mcp                 Serve say, look, now, watch, ask, when, learn, checkin and emit
                      as an MCP server on stdio, for any agent (see docs/agents.md)

Options:
  --device <id>       Pick a speaker, camera or microphone (say, look, ask)
  -h, --help          Show this help
  -v, --version       Show the version`;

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
  if (first === undefined || first === "--help" || first === "-h" || first === "help") {
    output.out(usage);
    return 0;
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
    output.err(`Unknown command: ${first}\n\n${usage}`);
    return 1;
  }
  try {
    return await command(rest, { ...context, output });
  } catch (error) {
    output.err(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

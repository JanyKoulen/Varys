import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { findAgentKind } from "../agents/kinds.js";
import { loadAgentKinds } from "../app/config.js";
import {
  lastConversation,
  readTrace,
  type SharedTrace,
  shareable,
  traceFilePath,
} from "../app/trace-file.js";
import {
  allowedOutput,
  answeredOnScreen,
  hookOutput,
  judged,
  permissionRequestSchema,
  retryOutput,
  toolCallSchema,
} from "../chats/approve.js";
import { autoAllowed, tempRoots } from "../chats/auto-allow.js";
import { readChatTitle } from "../chats/chat-title.js";
import { type Harness, harnessOf } from "../chats/harness.js";
import {
  hookStatus,
  inClaudeCodeTerms,
  notificationMessage,
  quietEvents,
} from "../chats/notify.js";
import { type ControlClient, ControlError, NotRunningError } from "../control/control-client.js";
import { maxKeyFrames, maxObserveSeconds, retryFilePath } from "../control/control-protocol.js";
import { customEventNameProblem } from "../core/events.js";
import type { Output } from "../core/output.js";
import type { VarysPaths } from "../core/paths.js";
import { soundKind } from "../core/sounds.js";
import { errorMessage } from "../core/unknown.js";
import { parseDuration } from "../routines/duration.js";
import { loadRoutines } from "../routines/load.js";
import { type LessonKind, lessonLines, lessonWaiting } from "../senses/lesson-words.js";
import { maxWatchMs, watchEventProblem } from "../senses/watches.js";
import { keyFingerprint } from "../server/certificate.js";
import { readTimings, type Timings, timingSummary } from "./trace-timing.js";

export interface CommandContext {
  output: Output;
  paths: VarysPaths;
  client: ControlClient;
  env: NodeJS.ProcessEnv;
  /** Resolves with everything on stdin, or an empty string if nothing arrives quickly. */
  readStdin: () => Promise<string>;
  now?: () => Date;
  /** Resolves when the user answered a permission prompt on screen; for tests. */
  answered?: typeof answeredOnScreen;
  /** Finds the Claude Code or Codex process a hook runs under. */
  findHarness?: () => Promise<Harness | undefined>;
  /** True when a person is at the terminal, so `varys` alone opens the live view. */
  interactive?: boolean;
  /** Opens a link in the browser; for tests. */
  openLink?: (url: string) => Promise<void>;
  /**
   * Opens a Claude Code chat in the Claude desktop app, or undefined where that app isn't
   * installed; for tests.
   */
  openInDesktop?: ((sessionId: string, folder: string) => Promise<void>) | undefined;
}

type Command = (args: string[], context: CommandContext) => Promise<number>;

function fail(output: Output, error: unknown): number {
  output.err(errorMessage(error));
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
    options: { device: { type: "string" }, out: { type: "string" }, photo: { type: "boolean" } },
  });
  try {
    if (values.photo === true) {
      // Varys saves the photo itself, where the user keeps pictures.
      const photo = await client.photo(values.device ? { deviceId: values.device } : {});
      if (photo.instead !== undefined) output.err(photo.instead);
      output.out(photo.path);
      return 0;
    }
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

/** Prints what Varys senses right now, as the `now` tool returns it. */
const nowCommand: Command = async (args, { output, client }) => {
  const { values } = parseArgs({ args, options: { place: { type: "string" } } });
  try {
    output.out(await client.now(values.place === undefined ? {} : { place: values.place }));
    return 0;
  } catch (error) {
    return fail(output, error);
  }
};

/** Watches a place for a while; prints what happened and saves the key frames. */
const watchCommand: Command = async (args, { output, client, paths, now }) => {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { frames: { type: "string" }, place: { type: "string" }, out: { type: "string" } },
  });
  const ms = positionals.length === 1 ? parseDuration(positionals[0] ?? "") : undefined;
  const frames = values.frames === undefined ? 4 : Number(values.frames);
  const seconds = ms === undefined ? undefined : Math.round(ms / 1000);
  if (
    seconds === undefined ||
    seconds < 5 ||
    seconds > maxObserveSeconds ||
    !Number.isInteger(frames) ||
    frames < 0 ||
    frames > maxKeyFrames
  ) {
    output.err(
      `Usage: varys watch <5s to ${maxObserveSeconds / 60}m> [--frames 0-${maxKeyFrames}] [--place <place>] [--out <folder>]`,
    );
    return 2;
  }
  try {
    const result = await client.observe({
      seconds,
      frames,
      ...(values.place === undefined ? {} : { place: values.place }),
    });
    output.out(result.text);
    const folder = values.out ?? paths.frames;
    await mkdir(folder, { recursive: true });
    const time = (now ?? (() => new Date()))().getTime();
    for (const [index, frame] of result.frames.entries()) {
      const file = join(folder, `watch-${time}-${index + 1}.jpg`);
      await writeFile(file, Buffer.from(frame.image, "base64"), { mode: 0o600 });
      output.out(`Frame at ${frame.note}: ${file}`);
    }
    return 0;
  } catch (error) {
    return fail(output, error);
  }
};

/** Passes words to a running session, as saying "tell <session> …" does. */
const tell: Command = async (args, { output, client }) => {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { to: { type: "string" } },
  });
  const text = positionals.join(" ").trim();
  if (text === "") {
    output.err("Usage: varys tell [--to <session>] <words>");
    return 2;
  }
  try {
    output.out(await client.tell({ text, ...(values.to ? { to: values.to } : {}) }));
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
 * What a session is told when it starts while Varys is running, so any session can reach the
 * user out loud, not only the ones Varys started. Only a session that takes messages, such as
 * Claude Code's, hears that `when` messages it later.
 */
export function varysNote(takesMessages: boolean): string {
  const then = takesMessages
    ? "then messages this session so you can carry on"
    : "then says the line you give it";
  return [
    "Varys is running on this computer: the user's voice assistant, with the room's camera, microphone and speaker.",
    `If you need the user (a question, a decision, or work they'd want to hear is done), you can reach them out loud with the varys MCP tools: look sees the room through the camera (to check whether they're at their desk), say speaks a short line, ask asks a question out loud and returns their spoken answer, and when waits (with no tokens used) for them to come back to their desk, a sound like the doorbell, or another event, ${then}.`,
    "Use them only when the user would want to hear it now, in one or two short spoken sentences.",
  ].join("\n");
}

/**
 * Called from agents' hooks, e.g. Claude Code's and Codex's. It must never block or fail the user's session, so
 * it always prints JSON (`{}` unless it has something to add; Codex expects JSON from hooks)
 * and exits 0.
 */
const notify: Command = async (args, { output, client, env, paths, readStdin, findHarness }) => {
  let result = "{}";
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
    // Gemini CLI's and Cursor's hooks are read in Claude Code's words.
    const payload = inClaudeCodeTerms(JSON.parse(raw || "null"));
    const event = (payload as { hook_event_name?: unknown } | null)?.hook_event_name;
    // These only keep Varys's list of sessions up to date; the list says when a turn ends.
    const quiet = quietEvents.has(String(event));
    // The built-in agents and any added in config.json: their names, processes and inboxes.
    const kinds = await loadAgentKinds(paths.config);
    const message = quiet ? undefined : notificationMessage(source, payload, kinds);
    const tasks: Promise<void>[] = [];
    if (message !== undefined) {
      tasks.push(client.notify({ source, message }));
    }
    const status = hookStatus(payload);
    if (status !== undefined) {
      const starting = event === "SessionStart" && !status.end;
      tasks.push(
        (async () => {
          // Tells two sessions in one folder apart.
          const harness = await (findHarness ?? (() => harnessOf(process.ppid, kinds)))();
          const pid = harness === undefined ? {} : { harnessPid: harness.pid };
          const kind = findAgentKind(source, kinds) ?? findAgentKind(harness?.agent, kinds);
          const from = kind?.id;
          // Where the session takes messages, if its agent gives its hooks one.
          const socket = kind?.inboxIn?.(env);
          if (status.end) {
            await client.checkOut({ ...status, ...pid });
          } else {
            const { transcript, ...update } = status;
            // Its title in the agent's list of chats and the Claude app tells it apart.
            const title = transcript === undefined ? undefined : await readChatTitle(transcript);
            await client.status({
              ...update,
              ...pid,
              ...(from === undefined ? {} : { harness: from }),
              ...(socket === undefined || socket === "" ? {} : { socket }),
              ...(title === undefined ? {} : { title }),
            });
          }
          // Varys answered, so it is running: tell the new session it can use it.
          if (starting) {
            result = JSON.stringify({
              hookSpecificOutput: {
                hookEventName: "SessionStart",
                additionalContext: varysNote(socket !== undefined && socket !== ""),
              },
            });
          }
        })(),
      );
    }
    for (const outcome of await Promise.allSettled(tasks)) {
      if (outcome.status === "rejected") throw outcome.reason;
    }
  } catch (error) {
    if (!(error instanceof ControlError) && !(error instanceof SyntaxError)) {
      output.err(`varys notify: ${errorMessage(error)}`);
    }
  } finally {
    output.out(result);
  }
  return 0;
};

/**
 * Claude Code's PermissionRequest hook. Asks the user out loud and prints the decision; prints
 * `{}` (the prompt stays on screen) when nobody answers clearly, the user answers on screen
 * first, or Varys isn't running. In a run Varys started, which has no screen, an unclear answer
 * is a no.
 *
 * Also Claude Code's PermissionDenied hook, for a step auto mode stopped: asks out loud, and on
 * a yes tells Claude it may try the step again, which `varys allowed` then lets through.
 *
 * Always exits 0, so it can never break the session.
 */
const approve: Command = async (_args, { output, client, env, readStdin, answered }) => {
  let result = "{}";
  const done = new AbortController();
  try {
    const parsed = permissionRequestSchema.safeParse(JSON.parse((await readStdin()) || "null"));
    if (!parsed.success) return 0;
    const request = parsed.data;
    if (request.hook_event_name === "PermissionDenied") {
      if (request.session_id === undefined || !judged(request.reason)) return 0;
      const { decision } = await client.approve({
        toolName: request.tool_name,
        toolInput: request.tool_input,
        sessionId: request.session_id,
        stopped: request.reason ?? "",
        ...(request.cwd === undefined ? {} : { folder: request.cwd }),
        ...(env.VARYS_RUN === undefined ? {} : { run: true }),
      });
      result = retryOutput(decision);
      return 0;
    }
    // Cleaning up a scratch file in the temp folder isn't worth asking about out loud.
    const roots = await tempRoots(env);
    if (
      (await autoAllowed(request.tool_name, request.tool_input, request.cwd, roots)) !== undefined
    ) {
      result = hookOutput("allow");
      return 0;
    }
    const onScreen = new AbortController();
    if (request.transcript_path !== undefined) {
      void (answered ?? answeredOnScreen)(request.transcript_path, request, done.signal).then(() =>
        onScreen.abort(),
      );
    }
    const { decision, answer } = await client.approve(
      {
        toolName: request.tool_name,
        toolInput: request.tool_input,
        ...(request.session_id === undefined ? {} : { sessionId: request.session_id }),
        ...(request.cwd === undefined ? {} : { folder: request.cwd }),
        ...(env.VARYS_RUN === undefined ? {} : { run: true }),
      },
      onScreen.signal,
    );
    if (!onScreen.signal.aborted) {
      result = hookOutput(decision, answer, { run: env.VARYS_RUN !== undefined });
    }
  } catch (error) {
    if (
      !(error instanceof ControlError) &&
      !(error instanceof SyntaxError) &&
      !(error instanceof Error && error.name === "AbortError")
    ) {
      output.err(`varys approve: ${errorMessage(error)}`);
    }
  } finally {
    done.abort();
    output.out(result);
  }
  return 0;
};

/**
 * Claude Code's PreToolUse hook. Lets a tool call run when it is the retry of a step auto mode
 * stopped and the user then allowed out loud, once; prints `{}` for every other call, so the
 * session's own permission checks decide. Always exits 0.
 */
const allowed: Command = async (_args, { output, client, paths, readStdin }) => {
  let result = "{}";
  try {
    const parsed = toolCallSchema.safeParse(JSON.parse((await readStdin()) || "null"));
    if (!parsed.success) return 0;
    const call = parsed.data;
    const yes = await client.allowed({
      sessionId: call.session_id,
      toolName: call.tool_name,
      toolInput: call.tool_input,
    });
    if (yes) result = allowedOutput();
  } catch (error) {
    // Left behind by a Varys that stopped: without it the launcher answers without Node again.
    if (error instanceof NotRunningError) await rm(retryFilePath(paths), { force: true });
    else if (!(error instanceof ControlError) && !(error instanceof SyntaxError)) {
      output.err(`varys allowed: ${errorMessage(error)}`);
    }
  } finally {
    output.out(result);
  }
  return 0;
};

const stateWords = {
  working: "working",
  waiting: "done, waiting for you",
  approval: "needs your approval",
  idle: "idle",
  ended: "ended",
} as const;

/**
 * The open agent sessions and what each is doing; `--hours <n>` lists every session active in
 * the last n hours, ended ones too. `rename <agent> <name>` renames one.
 */
const agents: Command = async (args, { output, client }) => {
  try {
    if (args[0] === "rename") {
      const [, who, ...rest] = args;
      const name = rest.join(" ").trim();
      if (who === undefined || name === "") {
        output.err("Usage: varys agents rename <agent> <new name>, e.g. rename my-app Zapper");
        return 2;
      }
      const old = await client.rename(who, name);
      if (old === undefined) {
        output.err(`No agent session matches "${who}".`);
        return 1;
      }
      output.out(`Renamed ${old} to ${name}.`);
      return 0;
    }
    const { values } = parseArgs({ args, options: { hours: { type: "string" } } });
    const hours = values.hours === undefined ? undefined : Number(values.hours);
    if (hours !== undefined && !(hours > 0)) {
      output.err("Usage: varys agents [--hours <n>], e.g. --hours 5");
      return 2;
    }
    const list = await client.agents(
      hours === undefined ? {} : { withinMs: Math.round(hours * 3_600_000) },
    );
    if (list.length === 0) {
      output.out(
        hours === undefined
          ? "No agent sessions are open."
          : `No agent sessions in the last ${hours} hours.`,
      );
    }
    for (const agent of list) {
      const state = agent.state === undefined ? "" : `: ${stateWords[agent.state]}`;
      const note = agent.note === undefined ? "" : `, ${agent.note}`;
      const deaf = agent.socket === undefined ? " (can't take messages)" : "";
      output.out(`${agent.name}${state}${note}${deaf}`);
    }
    return 0;
  } catch (error) {
    return fail(output, error);
  }
};

/** Varys's own runs can't emit: a routine could otherwise set itself off again and again. */
const ownRunEmit = "Runs Varys started can't emit events, so a routine can't set itself off.";

const emit: Command = async (args, { output, client, env }) => {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { device: { type: "string" }, source: { type: "string" } },
  });
  const [name = "", ...rest] = positionals;
  const data = rest.join(" ").trim();
  if (name === "") {
    output.err("Usage: varys emit [--device <id>] [--source <name>] <event> [data]");
    return 2;
  }
  const problem = customEventNameProblem(name);
  if (problem !== undefined) {
    output.err(problem);
    return 2;
  }
  if (env.VARYS_RUN !== undefined) {
    output.err(ownRunEmit);
    return 1;
  }
  try {
    await client.emit({
      name,
      ...(data === "" ? {} : { data }),
      ...(values.source ? { source: values.source } : {}),
      ...(values.device ? { deviceId: values.device } : {}),
    });
    return 0;
  } catch (error) {
    return fail(output, error);
  }
};

/**
 * `varys when doorbell --say "Someone's at the door"`: Varys waits for the event, once, and
 * says the line when it happens. Without an event, lists what Varys is waiting for.
 */
const when: Command = async (args, { output, client }) => {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      say: { type: "string" },
      place: { type: "string" },
      within: { type: "string" },
      cancel: { type: "boolean" },
    },
  });
  const [event] = positionals;
  try {
    if (values.cancel === true) {
      if (event === undefined) {
        output.err("Usage: varys when --cancel <event>");
        return 2;
      }
      const stopped = await client.cancelWhen(event);
      output.out(
        stopped.length === 0
          ? `Varys wasn't waiting for ${event}.`
          : `Stopped waiting for ${event}.`,
      );
      return 0;
    }
    if (event === undefined) {
      const watches = await client.watches();
      if (watches.length === 0) output.out("Varys isn't waiting for anything.");
      for (const watch of watches) {
        const until = new Date(watch.until).toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
        });
        const place = watch.place === undefined ? "" : ` in ${watch.place}`;
        const say = watch.say === undefined ? "" : `, says "${watch.say}"`;
        output.out(`${watch.event}${place}: for ${watch.by}${say}, until ${until}`);
      }
      if (watches.length > 0) output.out("To stop waiting for one: varys when --cancel <event>");
      return 0;
    }
    const problem = watchEventProblem(event);
    const withinMs = values.within === undefined ? undefined : parseDuration(values.within);
    if (problem !== undefined || values.say === undefined) {
      output.err(
        problem ?? 'Usage: varys when <event> --say "<line>" [--place <place>] [--within 2h]',
      );
      return 2;
    }
    if (values.within !== undefined && (withinMs === undefined || withinMs > maxWatchMs)) {
      output.err("--within must be a duration of at most 24h, like 30m or 2h");
      return 2;
    }
    const watch = await client.when({
      event,
      say: values.say,
      ...(values.place === undefined ? {} : { place: values.place }),
      ...(withinMs === undefined ? {} : { withinMs: Math.max(60_000, withinMs) }),
      by: "a script",
    });
    const until = new Date(watch.until).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    });
    const senses =
      watch.lookout !== undefined
        ? ` Varys is ${watch.lookout}.`
        : watch.near !== undefined && watch.near.length > 0
          ? ` It isn't something Varys can hear or see; close ones: ${watch.near.join(", ")}.`
          : "";
    output.out(`Waiting for ${watch.event} until ${until}.${senses}`);
    return 0;
  } catch (error) {
    return fail(output, error);
  }
};

/** What `varys trace` left out, with how to see it. */
function leftOut(shared: SharedTrace | undefined): string | undefined {
  if (shared === undefined) return undefined;
  const profile = shared.profiles > 0;
  const ignored = shared.ignored > 0;
  if (profile && ignored) {
    return "your profile and the words Varys ignored are left out, --private shows them";
  }
  if (profile) return "your profile is left out, --private shows it";
  if (ignored) return "the words Varys ignored are left out, --private shows them";
  return undefined;
}

/** The line `varys start` writes to the trace each time it starts. */
const startMarker = "==== Varys started";

const trace: Command = async (args, { output, paths, now }) => {
  const { values } = parseArgs({
    args,
    options: {
      all: { type: "boolean", default: false },
      private: { type: "boolean", default: false },
      timing: { type: "boolean", default: false },
      "since-start": { type: "boolean", default: false },
    },
  });
  const today = (now ?? (() => new Date()))();
  if (values.timing) {
    // Traces are kept for a week: how fast Varys answered over all of it, or since it last
    // started, to see what an update changed.
    const texts: string[] = [];
    for (let back = 6; back >= 0; back--) {
      const date = new Date(today);
      date.setDate(date.getDate() - back);
      const text = await readTrace(paths.logs, date);
      if (text !== undefined) texts.push(text);
    }
    let all = texts.join("\n");
    if (values["since-start"]) all = all.slice(Math.max(0, all.lastIndexOf(startMarker)));
    const timings = readTimings(all, new Map() as Timings);
    const span = values["since-start"] ? "since Varys last started" : "over the last week";
    if (timings.size === 0) {
      output.err(`No timed replies ${span} yet. Talk to Varys, then try again.`);
      return 1;
    }
    output.out(`How long after you stopped talking each step came, ${span}:`);
    for (const line of timingSummary(timings)) output.out(line);
    return 0;
  }
  const text = await readTrace(paths.logs, today);
  const file = traceFilePath(paths.logs, today);
  if (text === undefined || text.trim() === "") {
    output.err(`Nothing traced today yet (${file}). Run \`varys start\` first.`);
    return 1;
  }
  const shown = values.all ? text.trimEnd() : lastConversation(text);
  // Made to be shared, e.g. in a bug report: private details stay out unless asked for.
  const shared = values.private ? undefined : shareable(shown, text);
  output.out(shared?.text ?? shown);
  output.out("");
  const notes = [`from ${file}`];
  const left = leftOut(shared);
  if (left !== undefined) notes.push(left);
  if (!values.all) notes.push("--all prints the whole day");
  output.out(`(${notes.join("; ")})`);
  return 0;
};

/**
 * `varys learn [voice | face]`: Varys learns the user's voice or face now, from a few seconds
 * of talking or of looking at the camera, in place of what it learned before. Without one,
 * both. Varys must be running: it has the microphone and the camera.
 */
const learn: Command = async (args, { output, client }) => {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { place: { type: "string" } },
  });
  const [what, ...rest] = positionals;
  const kinds: LessonKind[] | undefined =
    what === undefined
      ? ["voice", "face"]
      : what === "voice" || what === "face"
        ? [what]
        : undefined;
  if (kinds === undefined || rest.length > 0) {
    output.err("Usage: varys learn [voice | face] [--place <place>]");
    return 2;
  }
  let failed = 0;
  for (const [index, kind] of kinds.entries()) {
    if (index > 0) output.out("");
    for (const line of lessonLines[kind]) output.out(line);
    let shown = "";
    try {
      const result = await client.learn(
        { what: kind, ...(values.place === undefined ? {} : { place: values.place }) },
        (update) => {
          const line = `  ${update.note ?? (update.started ? lessonWaiting[kind] : "Getting ready…")}`;
          if (line === shown) return;
          shown = line;
          output.out(line);
        },
      );
      if (result.learned) {
        output.out(`✓ ${result.text}`);
      } else {
        failed += 1;
        output.err(`! ${result.text}`);
      }
    } catch (error) {
      failed += 1;
      output.err(`! ${errorMessage(error)}`);
      // Varys isn't running: the other lesson can't happen either.
      if (error instanceof NotRunningError) break;
    }
  }
  return failed === 0 ? 0 : 1;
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

/**
 * Opens today's conversation with Varys: the chat itself where it shows in the Claude app, else a
 * copy in the agent, in the general folder, so reading it or asking about it there leaves Varys's
 * own conversation alone.
 */
const today: Command = async (args, context) => {
  const { output, paths, interactive, now, openLink, env } = context;
  const { values } = parseArgs({ args, options: { print: { type: "boolean" } } });
  const { createDayBook, dayBookFile } = await import("../routines/day-session.js");
  const { resumeCommand } = await import("../chats/resume.js");
  const book = createDayBook({ file: dayBookFile(paths) });
  const saved = book.saved();
  const at = (now ?? (() => new Date()))().getTime();
  if (saved === undefined || saved.day !== book.dayOf(at)) {
    output.out("Nothing has been said to Varys today yet.");
    return 0;
  }
  // The Claude desktop app lists a chat once it is opened there, so the chat itself opens in it.
  const { hasClaudeDesktop, moveTodayToDesktop, openInClaudeDesktop } = await import(
    "../chats/desktop-app.js"
  );
  const openInDesktop =
    "openInDesktop" in context
      ? context.openInDesktop
      : hasClaudeDesktop(env)
        ? openInClaudeDesktop
        : undefined;
  if (
    saved.agent === "claude-code" &&
    openInDesktop !== undefined &&
    values.print !== true &&
    interactive === true
  ) {
    const moved = await moveTodayToDesktop({
      book,
      folder: paths.agent,
      at,
      letGo: () => context.client.letGo(),
      open: openInDesktop,
    });
    if (moved.ok) {
      output.out(`Opened today's chat in the Claude app, as "${moved.name}".`);
      return 0;
    }
    if (moved.reason === "answering") {
      output.out("Varys is answering in today's chat right now. Try again in a moment.");
      return 1;
    }
    // A copy in a terminal is no help here: the user wants the chat itself in the app.
    if (moved.reason === "busy") {
      output.out(
        "Varys is still using today's chat. It can move to the Claude app once Varys has been quiet for a few minutes; try again then.",
      );
      return 1;
    }
    output.err(`Could not open it in the Claude app (${moved.detail ?? "it didn't say why"}).`);
  }
  if (saved.shown !== undefined) {
    const { name, url } = saved.shown;
    output.out(`Today's chat is in the Claude app, as "${name}": ${url}`);
    if (values.print === true || interactive !== true) return 0;
    try {
      await (openLink ?? (await import("./wizard/terminal.js")).openUrl)(url);
    } catch (error) {
      output.err(`Could not open it: ${errorMessage(error)}`);
      return 1;
    }
    return 0;
  }
  const opens = resumeCommand(saved.agent, saved.sessionId, undefined, { fork: true });
  if (opens === undefined) {
    output.out(
      `Today's conversation is ${saved.agent} session ${saved.sessionId}, in ${paths.agent}.`,
    );
    return 0;
  }
  const command = resumeCommand(saved.agent, saved.sessionId, paths.agent, { fork: true });
  if (values.print === true || interactive !== true) {
    output.out(command ?? opens);
    return 0;
  }
  const { spawn } = await import("node:child_process");
  return new Promise((resolve) => {
    // The agent's own command line, already quoted for a shell.
    const child = spawn(opens, { cwd: paths.agent, stdio: "inherit", shell: true });
    child.on("error", (error) => {
      output.err(`Could not open it: ${error.message}. Run it yourself: ${command ?? opens}`);
      resolve(1);
    });
    child.on("close", (code) => resolve(code ?? 0));
  });
};

/**
 * A one-time code for pairing a device that has no browser, such as a small board or a camera
 * bridge, with where it connects and the certificate it should expect. See docs/devices.md.
 */
const pair: Command = async (_args, { output, client, paths, now }) => {
  try {
    const { links, expiresAt, code } = await client.pair();
    const pairingCode = code ?? new URL(links[0] ?? "https://varys/").hash.replace("#pair=", "");
    if (pairingCode === "") throw new Error("Varys sent no pairing code.");
    const minutes = Math.max(
      1,
      Math.round((expiresAt - (now ?? (() => new Date()))().getTime()) / 60_000),
    );
    output.out(`Pairing code, for one device within ${minutes} minutes:`);
    output.out(`  ${pairingCode}`);
    for (const link of links) {
      const url = new URL(link);
      output.out(`  A phone opens: ${link}`);
      output.out(`  A device connects to: wss://${url.host}/ws/sensor`);
    }
    if (links.length === 0) {
      output.out("  Varys found no network address for devices to reach it on.");
    }
    try {
      const cert = await readFile(join(paths.home, "certs", "server.crt"), "utf8");
      output.out(`  Its key's SHA-256 fingerprint: ${keyFingerprint(cert)}`);
    } catch {
      // No certificate yet; Varys makes one when it starts.
    }
    output.out("How a device pairs and talks to Varys: docs/devices.md in the Varys folder.");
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
  const events = [
    ...new Set(routines.flatMap(({ trigger }) => (trigger.on === "event" ? [trigger.event] : []))),
  ].sort();
  // A misspelled event name never fires, so show which ones the routines wait for.
  const sounds = events.filter((event) => soundKind(event) !== undefined);
  const others = events.filter((event) => soundKind(event) === undefined);
  if (sounds.length > 0) output.out(`Sounds Varys listens for: ${sounds.join(", ")}`);
  if (others.length > 0) output.out(`Custom events: ${others.join(", ")}`);
  return 0;
};

/** What the doctor asks the running Varys: devices, places and the sessions it knows. */
function runningChecks(client: ControlClient) {
  return {
    sensors: () => client.sensors(),
    places: () => client.places(),
    agents: () => client.agents(),
  };
}

const setupCommand: Command = async (args, { output, paths, env, client, interactive }) => {
  // A person at a terminal gets the wizard; agents, scripts and flags get the plain setup.
  if (interactive === true && args.length === 0) {
    const { runWizardInTerminal } = await import("./wizard/terminal.js");
    return runWizardInTerminal({ paths, env, output });
  }
  // Loaded on demand: it pulls in the native model runtimes, which hooks like `notify` must not wait for.
  const { parseSetupArgs, setup } = await import("../setup/setup.js");
  return setup(parseSetupArgs(args), {
    paths,
    output,
    env,
    verify: async () => {
      const { doctor } = await import("../setup/doctor.js");
      return doctor({ paths, output, env, ...runningChecks(client) });
    },
  });
};

/** Walks through what macOS lets Varys's chats do, as setup does, to turn more on later. */
const permissionsCommand: Command = async (_args, { output, env }) => {
  if (process.platform !== "darwin") {
    output.out("Nothing to turn on here: only a Mac asks before apps may use other apps.");
    return 0;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    output.err("`varys permissions` needs a terminal, as it asks a question for each switch.");
    return 1;
  }
  const { colorLevel } = await import("./view/text.js");
  const { createPrompter, WizardCancelled } = await import("./wizard/prompts.js");
  const { macPermissionsStep } = await import("./wizard/mac-permissions.js");
  const prompter = createPrompter(
    process.stdin,
    process.stdout,
    colorLevel(process.stdout.getColorDepth?.() ?? 1, env),
  );
  try {
    prompter.heading("What may Varys do on this Mac?");
    await macPermissionsStep(prompter, env);
    return 0;
  } catch (error) {
    if (error instanceof WizardCancelled) return 130;
    throw error;
  } finally {
    prompter.close();
  }
};

const doctorCommand: Command = async (_args, { output, paths, env, client }) => {
  const { doctor } = await import("../setup/doctor.js");
  return (await doctor({ paths, output, env, ...runningChecks(client) })) === 0 ? 0 : 1;
};

const useCommand: Command = async (args, { output, paths, client }) => {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { place: { type: "string" } },
  });
  const [role, ...device] = positionals;
  const { use } = await import("./use.js");
  return use(role, device.join(" ").trim(), values.place, { output, paths, client });
};

const startCommand: Command = async (args, { output, paths, env }) => {
  const { parseStartArgs, start } = await import("../app/start.js");
  return start(parseStartArgs(args), { paths, output, env });
};

/** The live view in the terminal; it can start Varys itself, with `start`'s options. */
const viewCommand: Command = async (args, { output, client, env, paths }) => {
  const { values } = parseArgs({
    args,
    options: { port: { type: "string" }, verbose: { type: "boolean", default: false } },
  });
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    output.err("The live view needs a terminal. `varys agents` lists sessions as text.");
    return 1;
  }
  // On a computer that isn't set up yet, `varys` alone starts with the setup wizard, which
  // ends in this same live view.
  const { isFirstRun } = await import("./wizard/first-run.js");
  if (await isFirstRun(paths, client)) {
    const { runWizardInTerminal } = await import("./wizard/terminal.js");
    return runWizardInTerminal({ paths, env, output });
  }
  const { spawn } = await import("node:child_process");
  const { runView } = await import("./view/terminal.js");
  const { parseAppConfig, readConfigFile } = await import("../app/config.js");
  // A broken config.json is start's to report; the view still opens.
  const agent = await readConfigFile(paths.config)
    .then((raw) => parseAppConfig(raw).agent.default)
    .catch(() => undefined);
  const script = process.argv[1] ?? "";
  const startArgs = [
    "start",
    ...(values.port === undefined ? [] : ["--port", values.port]),
    ...(values.verbose ? ["--verbose"] : []),
  ];
  return runView({
    client,
    stdin: process.stdin,
    stdout: process.stdout,
    env,
    paths,
    ...(agent === undefined ? {} : { agent }),
    startVarys: () =>
      spawn(process.execPath, [script, ...startArgs], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      }),
  });
};

const hooksCommand: Command = async (args, { output, env }) => {
  const { defaultCliCommand } = await import("../setup/doctor.js");
  const { hookLocations, hookStatus, updateHooks } = await import("../setup/hooks.js");
  const { claudePluginId, claudePluginInstalled } = await import("../setup/plugin.js");
  const locations = hookLocations(env);
  // Claude Code gets its hooks with the Varys plugin; adding them here too would run each twice.
  const plugin = args[0] === "remove" ? false : await claudePluginInstalled();
  const pluginNote = `Claude Code hooks: from the Varys plugin (\`claude plugin disable ${claudePluginId}\` turns them off).`;
  switch (args[0]) {
    case "install": {
      if (plugin) output.out(pluginNote);
      const problems = await updateHooks({
        locations,
        cli: defaultCliCommand(),
        say: output.out,
        ...(plugin ? { only: "codex" as const } : {}),
      });
      return problems === 0 ? 0 : 1;
    }
    case "remove":
      return (await updateHooks({ locations, say: output.out })) === 0 ? 0 : 1;
    case "status":
    case undefined: {
      const status = await hookStatus(locations);
      output.out(
        plugin ? pluginNote : `Claude Code hooks: ${status.claude ? "installed" : "not installed"}`,
      );
      output.out(`Codex notifications: ${status.codex ? "installed" : "not installed"}`);
      return 0;
    }
    default:
      output.err("Usage: varys hooks [install | remove | status]");
      return 2;
  }
};

export const commands: Record<string, Command> = {
  view: viewCommand,
  agents,
  hooks: hooksCommand,
  start: startCommand,
  use: useCommand,
  say,
  look,
  now: nowCommand,
  watch: watchCommand,
  ask,
  tell,
  notify,
  approve,
  allowed,
  emit,
  when,
  learn,
  reset,
  today,
  pair,
  trace,
  check,
  setup: setupCommand,
  doctor: doctorCommand,
  permissions: permissionsCommand,
};

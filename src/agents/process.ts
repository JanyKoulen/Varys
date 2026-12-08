import { ChildProcess, spawn } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { basename, delimiter, dirname, extname, isAbsolute, join } from "node:path";
import { pathKey } from "./environment.js";

// Starting and stopping the programs agents are: finding the program to run (also an npm script or
// a Windows .cmd shim), running it with a time limit, reading its output line by line as it comes,
// and stopping it gently first (SIGINT, then SIGTERM, then SIGKILL) so it can end cleanly.

export interface CommandOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Written to stdin, which is then closed. Without input, stdin is closed immediately. */
  input?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Time between SIGINT, SIGTERM and SIGKILL when stopping the process. */
  killGraceMs?: number;
  maxOutputBytes?: number;
  /** Called once the process has actually started. */
  onSpawn?: () => void;
  /** Called with each stdout chunk as it arrives, before the process exits. */
  onStdout?: (chunk: Buffer) => void;
}

export interface CommandResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  spawnError?: NodeJS.ErrnoException;
}

const isWindows = process.platform === "win32";

/**
 * How long output may keep arriving after the process exits. A background child it left running
 * (`sleep 30 &`) holds the pipes open, so 'close' would wait for that child instead.
 */
const afterExitGraceMs = 500;

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Programs that run a script named by their next word, e.g. npm's `node …/bin/claude`. */
const interpreter = /^(node(js)?|bun|deno|python[\d.]*|(ba|da|z)?sh)(\.exe)?$/i;

/** At most this many spaces are tried inside a path, so a long command line costs little. */
const maxSpacesInPath = 8;

function isFile(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
  } catch {
    return false;
  }
}

/**
 * The first two words of a command line as `ps` shows it: the program, and what it runs. `ps`
 * joins words with spaces, so a path with a space in it, e.g. "/Users/Ann Lee/.local/bin/claude",
 * is taken whole only where that file exists.
 */
function leadingWords(command: string): string[] {
  const words: string[] = [];
  let rest = command.trim();
  while (words.length < 2 && rest !== "") {
    let word = rest.split(/\s/, 1)[0] ?? rest;
    if (isAbsolute(word)) {
      // Where the word could end instead, longest first: before a later space, or at the end.
      const ends = [...rest.matchAll(/\s+/g), { index: rest.length }]
        .map((at) => at.index)
        .filter((end) => end > word.length)
        .slice(0, maxSpacesInPath)
        .reverse();
      const end = ends.find((at) => isFile(rest.slice(0, at)));
      if (end !== undefined) word = rest.slice(0, end);
    }
    words.push(word);
    rest = rest.slice(word.length).trimStart();
  }
  return words;
}

/**
 * Whether a command line runs `program`: the program itself (`claude`, `claude.exe`,
 * `codex-aarch64-apple-darwin`), its script run by an interpreter (`node …/bin/claude`), or the
 * npm package's script (`node …/@scope/name/cli.js`). Only the script's own name counts, so
 * `node claude-helper.js` or `vim CLAUDE.md` is something else.
 */
export function runsProgram(command: string, program: string, npmPackage?: string): boolean {
  const own = new RegExp(`^${escapeRegExp(program)}([-.][\\w.-]*)?$`, "i");
  const sep = "[\\\\/]";
  const script =
    npmPackage === undefined
      ? undefined
      : new RegExp(`${sep}${npmPackage.split("/").map(escapeRegExp).join(sep)}${sep}`);
  const [runs, runsFile] = leadingWords(command);
  if (runs === undefined) return false;
  if (own.test(basename(runs)) || script?.test(runs) === true) return true;
  return (
    runsFile !== undefined &&
    interpreter.test(basename(runs)) &&
    (basename(runsFile).toLowerCase() === program.toLowerCase() || script?.test(runsFile) === true)
  );
}

/**
 * The `.cmd` or `.bat` script Windows would run for `command`, found as cmd.exe finds it: at the
 * path given, or in the first folder on PATH that has a program of that name.
 */
function windowsScript(command: string, env: NodeJS.ProcessEnv): string | undefined {
  const extension = extname(command).toLowerCase();
  if (extension !== "" && extension !== ".cmd" && extension !== ".bat") return undefined;
  const names =
    extension === "" ? [".com", ".exe", ".bat", ".cmd"].map((end) => command + end) : [command];
  const folders = /[\\/]/.test(command)
    ? [""]
    : (env[pathKey(env)] ?? "")
        .split(delimiter)
        .map((folder) => folder.replace(/^"(.*)"$/, "$1"))
        .filter((folder) => folder !== "");
  for (const folder of folders) {
    for (const name of names) {
      const file = folder === "" ? name : join(folder, name);
      // A program found first is what Windows starts anyway.
      if (isFile(file)) return /\.(cmd|bat)$/i.test(file) ? file : undefined;
    }
  }
  return undefined;
}

/**
 * What a script npm, pnpm or Yarn wrote for a package's command starts: the package's file, named
 * from the script's own folder (`"%dp0%\node_modules\…\cli.js"`), and whether Node runs it.
 */
function shimTarget(script: string): { file: string; node: boolean } | undefined {
  let text: string;
  try {
    text = readFileSync(script, "utf8");
  } catch {
    return undefined;
  }
  const named = [...text.matchAll(/"%~?dp0%?\\([^"%]+)"/gi)].map((match) => match[1] ?? "");
  const target = named.at(-1);
  if (target === undefined) return undefined;
  const file = join(dirname(script), ...target.split("\\"));
  if (!isFile(file)) return undefined;
  // The script runs its file with the node.exe beside it if there is one, else with Node on PATH.
  const node = named.slice(0, -1).some((name) => /^node\.exe$/i.test(name));
  return node || /\.(exe|com)$/i.test(file) ? { file, node } : undefined;
}

/**
 * The program and arguments to spawn for `command`. On Windows, npm installs a CLI such as Codex,
 * Gemini or an npm-installed Claude Code as a `.cmd` script, which spawn can't start: it finds
 * only `.exe` and `.com` files, and Node refuses a `.cmd` without a shell (CVE-2024-27980). A
 * shell is no way out, as cmd.exe can't pass on an argument with a line break, such as Claude's
 * system prompt. So the script's own target is started instead: its JavaScript file with this
 * Node, or the program it runs.
 */
export function programToStart(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } {
  const script = platform === "win32" ? windowsScript(command, env) : undefined;
  const target = script === undefined ? undefined : shimTarget(script);
  if (target === undefined) return { command, args: [...args] };
  return target.node
    ? { command: process.execPath, args: [target.file, ...args] }
    : { command: target.file, args: [...args] };
}

/** Quotes a word for a POSIX shell, unless it needs no quoting. */
export function shellQuote(text: string): string {
  return /^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;
}

/** The most of a long output's start that is kept; the rest of the budget goes to its end. */
const maxHeadBytes = 64 * 1024;

/**
 * Collects a stream's output within `limit` bytes. Past the limit it keeps a little of the start
 * and the rest from the end, because that is where answers are: the last paragraph, Claude's
 * `result` line, Codex's `turn.completed`. A marker line stands where output was left out.
 */
function collect(
  stream: NodeJS.ReadableStream | null,
  limit: number,
  onChunk?: (chunk: Buffer) => void,
): () => string {
  const headLimit = Math.min(maxHeadBytes, Math.floor(limit / 4));
  const head: Buffer[] = [];
  let headSize = 0;
  const tail = createTail(limit - headLimit);
  stream?.on("data", (chunk: Buffer) => {
    onChunk?.(chunk);
    const kept = chunk.subarray(0, Math.max(0, headLimit - headSize));
    if (kept.length > 0) {
      head.push(kept);
      headSize += kept.length;
    }
    tail.add(chunk.subarray(kept.length));
  });
  return () => {
    const start = Buffer.concat(head);
    const end = Buffer.concat(tail.chunks);
    if (tail.dropped === 0) return Buffer.concat([start, end]).toString("utf8");
    return joinCut(start, end, tail.dropped, tail.cutAtLineStart);
  };
}

/** The last `limit` bytes of a stream, and how many came before them and were dropped. */
function createTail(limit: number) {
  const tail = { chunks: [] as Buffer[], dropped: 0, cutAtLineStart: false, add };
  let size = 0;
  function add(chunk: Buffer): void {
    if (chunk.length === 0) return;
    tail.chunks.push(chunk);
    size += chunk.length;
    for (let first = tail.chunks[0]; first !== undefined && size > limit; first = tail.chunks[0]) {
      const over = Math.min(first.length, size - limit);
      tail.chunks[0] = first.subarray(over);
      if (over === first.length) tail.chunks.shift();
      size -= over;
      tail.dropped += over;
      tail.cutAtLineStart = first[over - 1] === 0x0a;
    }
  }
  return tail;
}

/**
 * Joins the kept start and end of a cut output with a marker line between them. Each side is
 * trimmed to whole lines, so a JSON line or a character cut in half is left out, not kept broken.
 */
function joinCut(start: Buffer, end: Buffer, dropped: number, cutAtLineStart: boolean): string {
  const headEnd = start.lastIndexOf(0x0a) + 1;
  const head = headEnd > 0 ? start.subarray(0, headEnd) : start;
  const tailStart = cutAtLineStart ? 0 : end.indexOf(0x0a) + 1;
  // A tail that is one long unfinished line is kept as it is: there is nothing else to keep.
  const tail = tailStart < end.length ? end.subarray(tailStart) : end;
  const left = dropped + start.length - head.length + end.length - tail.length;
  const lineBreak = head.at(-1) === 0x0a || head.length === 0 ? "" : "\n";
  const marker = `[… ${left} bytes of output left out …]`;
  return `${head.toString("utf8")}${lineBreak}${marker}\n${tail.toString("utf8")}`;
}

/** Feeds a chunked stream to `onLine` one line at a time. Returns the unconsumed tail. */
export function consumeLines(
  buffer: string,
  chunk: string,
  onLine: (line: string) => void,
): string {
  // A long line comes in many chunks: only the one that ends it is searched, or each chunk
  // would search the whole line again.
  if (!chunk.includes("\n")) return buffer + chunk;
  const text = buffer + chunk;
  let start = 0;
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", start)) {
    onLine(text.slice(start, index).replace(/\r$/, ""));
    start = index + 1;
  }
  return text.slice(start);
}

function sendSignal(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) {
    return;
  }
  if (isWindows) {
    // Windows has no signals or process groups; taskkill /T also ends the agent's own children.
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }).on(
      "error",
      () => child.kill(),
    );
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

/**
 * Starts a program (from `programToStart`) with pipes for its input and output, in its own
 * process group so that `sendSignal` reaches the children it starts too.
 */
export function spawnProgram(
  program: { command: string; args: readonly string[] },
  options: { cwd?: string | undefined; env: NodeJS.ProcessEnv },
): ChildProcess {
  try {
    return spawn(program.command, program.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: !isWindows,
      windowsHide: true,
    });
  } catch (error) {
    // Node throws some failures to start, e.g. a folder that is a file or arguments too long,
    // and reports the rest, e.g. a program that isn't installed, as events. These are reported
    // the same way, on a process marked ended, as Node marks one that couldn't start.
    const failed = Object.assign(new ChildProcess(), { exitCode: -1 });
    process.nextTick(() => {
      failed.emit("error", error);
      failed.emit("close", -1, null);
    });
    return failed;
  }
}

/** Asks a running program to stop, and kills it if it is still running `graceMs` later. */
export function stopProgram(child: ChildProcess, graceMs: number): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  sendSignal(child, "SIGTERM");
  setTimeout(() => sendSignal(child, "SIGKILL"), graceMs).unref();
}

/**
 * Closes a long-running program's input and waits for it to exit, stopping it if it hasn't
 * `graceMs` later.
 */
export async function endProgram(child: ChildProcess, graceMs: number): Promise<void> {
  const exited = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once("close", () => resolve());
  });
  child.stdin?.end();
  const kill = setTimeout(() => stopProgram(child, graceMs), graceMs);
  kill.unref();
  await exited;
  clearTimeout(kill);
}

/**
 * Runs a command with an argument array (never a shell) in its own process group.
 * Neither agent CLI has a wall-clock limit, so the timeout is enforced here: SIGINT first so
 * the agent can end its turn cleanly, then SIGTERM, then SIGKILL.
 */
export function runCommand(
  command: string,
  args: readonly string[],
  options: CommandOptions,
): Promise<CommandResult> {
  const killGraceMs = options.killGraceMs ?? 5000;
  const maxOutputBytes = options.maxOutputBytes ?? 4 * 1024 * 1024;

  return new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve({
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        aborted: true,
      });
      return;
    }

    const program = programToStart(command, args, options.env);
    const child = spawnProgram(program, options);

    child.on("spawn", () => options.onSpawn?.());
    const stdout = collect(child.stdout, maxOutputBytes, options.onStdout);
    const stderr = collect(child.stderr, maxOutputBytes);
    const timers: NodeJS.Timeout[] = [];
    let timedOut = false;
    let aborted = false;
    let stopping = false;
    let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let settled = false;

    const finish = (
      exitCode: number | null,
      signal: NodeJS.Signals | null,
      spawnError?: NodeJS.ErrnoException,
    ) => {
      if (settled) {
        return;
      }
      settled = true;
      for (const timer of timers) {
        clearTimeout(timer);
      }
      options.signal?.removeEventListener("abort", onAbort);
      const result: CommandResult = {
        exitCode,
        signal,
        stdout: stdout(),
        stderr: stderr(),
        timedOut,
        aborted,
      };
      if (spawnError !== undefined) {
        result.spawnError = spawnError;
      }
      resolve(result);
    };

    const stop = () => {
      if (stopping) {
        return;
      }
      stopping = true;
      sendSignal(child, "SIGINT");
      timers.push(
        setTimeout(() => {
          sendSignal(child, "SIGTERM");
          timers.push(
            setTimeout(() => {
              sendSignal(child, "SIGKILL");
              // A grandchild that escaped the process group may still hold the pipes open.
              timers.push(
                setTimeout(() => {
                  child.stdout?.destroy();
                  child.stderr?.destroy();
                  finish(null, "SIGKILL");
                }, killGraceMs),
              );
            }, killGraceMs),
          );
        }, killGraceMs),
      );
    };

    function onAbort() {
      aborted = true;
      if (exit === undefined) {
        stop();
      } else {
        finishAfterExit();
      }
    }

    // Stops waiting for output that a child the process left behind still holds open.
    const finishAfterExit = () => {
      child.stdout?.destroy();
      child.stderr?.destroy();
      finish(exit?.code ?? null, exit?.signal ?? null);
    };

    options.signal?.addEventListener("abort", onAbort, { once: true });
    timers.push(
      setTimeout(() => {
        // Once the process has exited, its answer is in; only the grace for its output is left.
        if (exit !== undefined) return;
        timedOut = true;
        stop();
      }, options.timeoutMs),
    );

    child.on("error", (error: NodeJS.ErrnoException) => {
      if (child.pid === undefined) {
        finish(null, null, error);
      }
    });
    child.on("exit", (code, signal) => {
      exit = { code, signal };
      timers.push(setTimeout(finishAfterExit, afterExitGraceMs));
    });
    child.on("close", (code, signal) => finish(code, signal));

    // The agent may exit before reading its input; that is reported through the exit code.
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.input ?? "");
  });
}

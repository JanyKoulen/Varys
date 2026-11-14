import { type ChildProcess, spawn } from "node:child_process";
import { basename } from "node:path";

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

export const isWindows = process.platform === "win32";

/**
 * How long output may keep arriving after the process exits. A background child it left running
 * (`sleep 30 &`) holds the pipes open, so 'close' would wait for that child instead.
 */
const afterExitGraceMs = 500;

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Whether a command line runs `program`, by the program itself (`claude`, `claude.exe`,
 * `claude-2.1`) or by the npm package whose script it runs (`node …/@scope/name/cli.js`).
 */
export function runsProgram(command: string, program: string, npmPackage?: string): boolean {
  const own = new RegExp(`^${escapeRegExp(program)}([-.][\\w.-]*)?$`, "i");
  const sep = "[\\\\/]";
  const script =
    npmPackage === undefined
      ? undefined
      : new RegExp(`${sep}${npmPackage.split("/").map(escapeRegExp).join(sep)}${sep}`);
  return command
    .split(/\s+/)
    .slice(0, 2)
    .some((part) => own.test(basename(part)) || script?.test(part) === true);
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
  const text = buffer + chunk;
  let start = 0;
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", start)) {
    onLine(text.slice(start, index).replace(/\r$/, ""));
    start = index + 1;
  }
  return text.slice(start);
}

export function sendSignal(child: ChildProcess, signal: NodeJS.Signals): void {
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

    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: !isWindows,
      windowsHide: true,
    });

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

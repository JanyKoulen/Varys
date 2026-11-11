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

function collect(
  stream: NodeJS.ReadableStream | null,
  limit: number,
  onChunk?: (chunk: Buffer) => void,
): () => string {
  const chunks: Buffer[] = [];
  let size = 0;
  stream?.on("data", (chunk: Buffer) => {
    onChunk?.(chunk);
    if (size >= limit) {
      return;
    }
    const kept = chunk.subarray(0, limit - size);
    chunks.push(kept);
    size += kept.length;
  });
  return () => Buffer.concat(chunks).toString("utf8");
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
      stop();
    }

    options.signal?.addEventListener("abort", onAbort, { once: true });
    timers.push(
      setTimeout(() => {
        timedOut = true;
        stop();
      }, options.timeoutMs),
    );

    child.on("error", (error: NodeJS.ErrnoException) => {
      if (child.pid === undefined) {
        finish(null, null, error);
      }
    });
    child.on("close", (code, signal) => finish(code, signal));

    // The agent may exit before reading its input; that is reported through the exit code.
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.input ?? "");
  });
}

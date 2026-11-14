import { execFile } from "node:child_process";

// What this computer's screen shows the user: whether the app in front holds a given process,
// such as the terminal or desktop app a chat runs in, and how long the keyboard and mouse have
// been still. Varys asks when a chat finishes, to tell whether the user sees its answer there.
// It names no app: the app in front is matched by process, up the chat's own process tree.
// Only macOS answers for now; elsewhere every answer is "can't tell".

/** Runs a command and resolves with what it printed; rejects when it fails. */
export type RunCommand = (command: string, args: readonly string[]) => Promise<string>;

export interface Screen {
  /**
   * Whether the app in front holds this process, e.g. Claude Code's: true when it runs in that
   * app, false when it runs in another app, undefined when Varys can't tell, as for a process
   * outside every app (a detached tmux) or on a system Varys can't ask.
   */
  inFront(pid: number): Promise<boolean | undefined>;
  /** How long since the user last typed or moved the mouse, in milliseconds, if Varys can tell. */
  idleMs(): Promise<number | undefined>;
}

const maxDepth = 24;

function runCommand(command: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, [...args], { timeout: 2000, maxBuffer: 8 * 1024 * 1024 }, (error, out) =>
      error === null ? resolve(out) : reject(error),
    );
  });
}

/** Parent process ids from `ps -A -o pid=,ppid=`. */
export function parseParents(text: string): Map<number, number> {
  const parents = new Map<number, number>();
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)/.exec(line);
    if (match !== null) parents.set(Number(match[1]), Number(match[2]));
  }
  return parents;
}

/** The process ids of every app, from `lsappinfo list`. */
export function parseAppPids(text: string): Set<number> {
  return new Set([...text.matchAll(/\bpid\s*=\s*(\d+)/g)].map((match) => Number(match[1])));
}

/** The app in front's process id, from `lsappinfo info -only pid <front>`: `"pid"=413`. */
export function parseFrontPid(text: string): number | undefined {
  const match = /"?pid"?\s*=\s*(\d+)/.exec(text);
  return match === null ? undefined : Number(match[1]);
}

/** Nanoseconds since the last input, from `ioreg -c IOHIDSystem`. */
export function parseIdleNs(text: string): number | undefined {
  const match = /"HIDIdleTime"\s*=\s*(\d+)/.exec(text);
  return match === null ? undefined : Number(match[1]);
}

/**
 * Whether `pid` runs in the app `front`: walks up its parents to the first app among `apps`.
 * Undefined when it reaches none.
 */
export function runsIn(
  pid: number,
  front: number,
  apps: ReadonlySet<number>,
  parents: ReadonlyMap<number, number>,
): boolean | undefined {
  let current: number | undefined = pid;
  for (let depth = 0; depth < maxDepth && current !== undefined && current > 1; depth += 1) {
    if (current === front) return true;
    if (apps.has(current)) return false;
    current = parents.get(current);
  }
  return undefined;
}

export function createScreen(
  run: RunCommand = runCommand,
  platform: NodeJS.Platform = process.platform,
): Screen {
  const mac = platform === "darwin";
  /** Undefined where the command fails: a question Varys can't answer is "can't tell". */
  const tryRun = (command: string, args: readonly string[]) =>
    run(command, args).catch(() => undefined);

  return {
    async inFront(pid) {
      if (!mac) return undefined;
      const asn = (await tryRun("lsappinfo", ["front"]))?.trim();
      if (asn === undefined || asn === "") return undefined;
      const [info, list, table] = await Promise.all([
        tryRun("lsappinfo", ["info", "-only", "pid", asn]),
        tryRun("lsappinfo", ["list"]),
        tryRun("ps", ["-A", "-o", "pid=,ppid="]),
      ]);
      const front = info === undefined ? undefined : parseFrontPid(info);
      if (front === undefined || list === undefined || table === undefined) return undefined;
      return runsIn(pid, front, parseAppPids(list), parseParents(table));
    },
    async idleMs() {
      if (!mac) return undefined;
      const out = await tryRun("ioreg", ["-c", "IOHIDSystem", "-d", "4"]);
      const ns = out === undefined ? undefined : parseIdleNs(out);
      return ns === undefined ? undefined : Math.round(ns / 1_000_000);
    },
  };
}

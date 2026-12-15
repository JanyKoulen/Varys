import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

/** A stand-in for a screen helper: answers each request line with `reply`. */
export function fakeHelper(
  reply: (request: Record<string, unknown>) => Record<string, unknown> | undefined,
) {
  const requests: Record<string, unknown>[] = [];
  let starts = 0;
  let kills = 0;
  let current: (EventEmitter & { stdin: PassThrough; stdout: PassThrough }) | undefined;
  const start = async (): Promise<ChildProcess> => {
    starts += 1;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      exitCode: null,
      signalCode: null,
      // Ends as a helper does when stopped: its exit, then its streams closed.
      kill: () => {
        kills += 1;
        setImmediate(() => {
          child.emit("exit", null, "SIGTERM");
          child.emit("close", null, "SIGTERM");
        });
        return true;
      },
    });
    stdin.on("data", (chunk: Buffer) => {
      for (const line of chunk
        .toString()
        .split("\n")
        .filter((each) => each !== "")) {
        const request = JSON.parse(line) as Record<string, unknown>;
        requests.push(request);
        const answer = reply(request);
        if (answer !== undefined)
          stdout.write(`${JSON.stringify({ id: request.id, ...answer })}\n`);
      }
    });
    current = child;
    return child as unknown as ChildProcess;
  };
  return {
    start,
    requests,
    starts: () => starts,
    kills: () => kills,
    exit: () => current?.emit("exit", 1),
    stdinError: (error: Error) => current?.stdin.emit("error", error),
  };
}

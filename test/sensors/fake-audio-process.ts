import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

// Fake recording and playing processes, and a fake sound system that starts them, for the
// computer's own audio (computer-audio.ts, linux-audio.ts, windows-audio.ts).

export interface FakeProcess {
  process: ChildProcess;
  command: string;
  args: string[];
  stdout: PassThrough;
  stderr: PassThrough;
  /** Every sample written to its stdin, in order. */
  written: number[];
  killed: boolean;
  exit(code: number | null): void;
}

export function fakeProcess(command: string, args: string[]): FakeProcess {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const written: number[] = [];
  stdin.on("data", (chunk: Buffer) => {
    for (let index = 0; index + 1 < chunk.length; index += 2) {
      written.push(chunk.readInt16LE(index));
    }
  });
  const emitter = new EventEmitter();
  const fake: FakeProcess = {
    process: undefined as unknown as ChildProcess,
    command,
    args,
    stdout,
    stderr,
    written,
    killed: false,
    exit: (code) => emitter.emit("exit", code),
  };
  fake.process = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    kill: () => {
      fake.killed = true;
      return true;
    },
  }) as unknown as ChildProcess;
  return fake;
}

/** A sound system that answers the commands it is given, as `answers` says. */
export function fakeSystem(answers: Record<string, string | Error>) {
  const commands: string[] = [];
  const spawned: FakeProcess[] = [];
  const exits: Array<() => void> = [];
  return {
    commands,
    spawned,
    exits,
    deps: {
      run: async (command: string, args: string[]) => {
        const line = [command, ...args].join(" ");
        commands.push(line);
        const answer = Object.entries(answers).find(([start]) => line.startsWith(start))?.[1];
        if (answer instanceof Error) throw answer;
        return { stdout: answer ?? "" };
      },
      spawn: (command: string, args: string[]) => {
        const fake = fakeProcess(command, args);
        spawned.push(fake);
        return fake.process;
      },
      atExit: (undo: () => void) => {
        exits.push(undo);
        return () => {
          exits.splice(exits.indexOf(undo), 1);
        };
      },
    },
  };
}

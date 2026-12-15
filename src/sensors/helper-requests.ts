import type { ChildProcess } from "node:child_process";
import { defined } from "../core/defined.js";
import { hideSecrets } from "../core/secrets.js";
import { isRecord } from "../core/unknown.js";
import { eachLine, stopProcess } from "./helper-process.js";
import { type FrontWindow, type ScreenElement, ScreenError } from "./screen-control.js";

// Talking to a screen helper that stays running: the Mac's (native/mac-screen.swift) and
// Windows' (native/windows-screen.cs). Each request is one line of JSON with an id, and each
// answer one line with the same id, so a move costs a few milliseconds rather than a program's
// start. The helper starts with the first request, and again with the next one after it stops.

/** What the helper answered: `ok`, and what it says, or `error`. */
export type Answer = Record<string, unknown>;

export interface HelperRequests {
  /** Sends one request and resolves with its answer, whatever it says. */
  ask(request: Record<string, unknown>): Promise<Answer>;
  /** Starts the helper ahead of the first request; never throws. */
  prepare(): Promise<void>;
  /** Stops the helper, and resolves once it has gone; requests still waiting fail. */
  close(): Promise<void>;
}

/** How long one request may take: listing a large page is the slowest. */
const requestMs = 8000;

/**
 * Requests to the helper `start` starts. A helper that can't be built or started fails the
 * request with why, and is tried again on the next. `signal` aborts as the requests close, so a
 * helper still being built (the Mac's takes half a minute the first time) doesn't hold up a stop.
 */
export function createHelperRequests(
  start: (signal: AbortSignal) => Promise<ChildProcess>,
): HelperRequests {
  let helper: Promise<ChildProcess> | undefined;
  let closing = new AbortController();
  let nextId = 1;
  const waiting = new Map<
    number,
    { resolve: (answer: Answer) => void; reject: (error: Error) => void }
  >();

  const failAll = (error: Error) => {
    for (const each of waiting.values()) each.reject(error);
    waiting.clear();
  };

  const running = (): Promise<ChildProcess> => {
    if (helper !== undefined) return helper;
    const starting = start(closing.signal).then((child) => {
      eachLine(child.stdout, (line) => {
        let answer: unknown;
        try {
          answer = JSON.parse(line);
        } catch {
          return;
        }
        if (!isRecord(answer) || typeof answer.id !== "number") return;
        const entry = waiting.get(answer.id);
        if (entry === undefined) return;
        waiting.delete(answer.id);
        entry.resolve(answer);
      });
      const gone = () => {
        // The next move starts it again.
        if (helper === starting) helper = undefined;
        failAll(new ScreenError("failed", "The screen helper stopped; try again."));
      };
      child.once("exit", gone);
      child.once("error", gone);
      // A helper that stopped makes the next write fail with EPIPE; `gone` already answers that.
      child.stdin?.on("error", () => {});
      return child;
    });
    starting.catch(() => {
      if (helper === starting) helper = undefined;
    });
    helper = starting;
    return starting;
  };

  return {
    async ask(request) {
      const child = await running();
      const id = nextId++;
      return new Promise<Answer>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiting.delete(id);
          reject(new ScreenError("failed", "The app in front didn't answer in time."));
        }, requestMs);
        waiting.set(id, {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        child.stdin?.write(`${JSON.stringify({ ...request, id })}\n`);
      });
    },
    async prepare() {
      await running().catch(() => {});
    },
    async close() {
      const current = helper;
      helper = undefined;
      failAll(new ScreenError("failed", "Varys is stopping."));
      // A build under way stops; one already started is stopped once it is there.
      closing.abort();
      closing = new AbortController();
      const child = await current?.catch(() => undefined);
      if (child === undefined || child.exitCode !== null || child.signalCode !== null) return;
      const gone = new Promise<void>((resolve) => child.once("close", () => resolve()));
      stopProcess(child);
      await gone;
    },
  };
}

/** The helper's own reason, as a sentence: "no such element" as "No such element." */
export function helperError(answer: Answer): ScreenError {
  return new ScreenError(
    "failed",
    typeof answer.error === "string"
      ? `${answer.error.charAt(0).toUpperCase()}${answer.error.slice(1)}.`
      : "That didn't work; tell the user, or do it another way.",
  );
}

const text = (value: unknown) => (typeof value === "string" ? value : undefined);
/** Text the screen shows, with any key or password in it hidden before an agent reads it. */
const shown = (value: unknown) => (typeof value === "string" ? hideSecrets(value) : undefined);

/** The app in front, its window and the field the cursor is in, from a helper's answer. */
export function parseFront(answer: Answer): FrontWindow {
  return defined({
    app: text(answer.app),
    window: shown(answer.window),
    focused: shown(answer.focused),
  });
}

/** The elements in the helper's answer, skipping any it wrote in a shape it shouldn't. */
export function parseElements(value: unknown): ScreenElement[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): ScreenElement[] => {
    if (!isRecord(item) || typeof item.role !== "string") return [];
    return [
      {
        role: item.role,
        ...defined({
          name: shown(item.name),
          value: shown(item.value),
          focused: item.focused === true ? true : undefined,
          disabled: item.disabled === true ? true : undefined,
        }),
      },
    ];
  });
}

import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import type { Prompter } from "../../../src/cli/wizard/prompts.js";
import type { PlacesResponse, ViewState } from "../../../src/control/control-protocol.js";

// A running Varys and a terminal, both faked, for the steps of setup that talk to Varys.

/** The computer's own microphone and speaker, on as Varys starts on a Mac. */
export const sound = {
  microphone: { name: "Mac speakers and mic", on: true },
  speaker: { name: "Mac speakers and mic", on: true },
};

const mac = { id: "mac-audio", name: "Mac speakers and mic" };

export function view(overrides: Partial<ViewState> = {}): ViewState {
  return {
    place: { id: "home", name: "Home" },
    places: [{ id: "home", name: "Home", devices: sound }],
    consoleUrl: "http://localhost:8443/console/",
    voice: "ready",
    levels: [0.2],
    devices: {},
    sessions: [],
    tasks: [],
    routines: [],
    conversation: [],
    log: [],
    ...overrides,
  };
}

type Place = PlacesResponse["places"][number];

/**
 * A running Varys whose state the test moves on. `answers` are what the user says back to each
 * question Varys asks out loud; nothing heard once they run out.
 */
export function fakeVarys(options: { running?: boolean; answers?: string[]; place?: Place } = {}) {
  let state = view();
  const watchers = new Set<(state: ViewState) => void>();
  let started = options.running ?? false;
  const said: string[] = [];
  const asked: string[] = [];
  const used: { role: string; device?: string }[] = [];
  const answers = [...(options.answers ?? [])];
  const place: Place = options.place ?? {
    id: "home",
    name: "Home",
    chosen: {},
    using: { microphone: mac, speaker: mac },
    options: { microphone: [mac], speaker: [mac], camera: [] },
  };
  const update = (next: Partial<ViewState>) => {
    state = { ...state, ...next };
    for (const watcher of watchers) watcher(state);
  };
  const client = {
    sensors: async () => {
      if (!started) throw new Error("Varys isn't running.");
      return [];
    },
    say: async ({ text }: { text: string }) => {
      said.push(text);
      return {};
    },
    ask: async ({ question }: { question: string }) => {
      asked.push(question);
      const answer = answers.shift() ?? "";
      // As Varys does: the question and its answer join the conversation.
      update({
        conversation: [
          ...state.conversation,
          { at: Date.now(), who: "varys", text: question, kind: "asked" },
          ...(answer === "" ? [] : [{ at: Date.now(), who: "you", text: answer }]),
        ],
      });
      return answer;
    },
    places: async () => [place],
    use: async ({
      role,
      device,
    }: {
      role: "microphone" | "speaker" | "camera";
      device?: string;
    }) => {
      used.push({ role, ...(device === undefined ? {} : { device }) });
      const picked = place.options[role].find((each) => each.id === device);
      if (picked !== undefined) place.using[role] = picked;
      return { place: place.id, ...(picked === undefined ? {} : { device: picked }), ready: true };
    },
    learn: async () => {
      throw new Error("Not part of this step.");
    },
    stop: async () => {},
    watch: (onState: (state: ViewState) => void, signal: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        if (!started) {
          reject(new Error("Varys isn't running."));
          return;
        }
        signal.addEventListener("abort", () => {
          watchers.delete(onState);
          resolve();
        });
        watchers.add(onState);
        onState(state);
      }),
  };
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    exitCode: null,
    kill: () => true,
  }) as unknown as ChildProcess;
  return {
    client,
    child,
    said,
    asked,
    used,
    place,
    get state() {
      return state;
    },
    start() {
      started = true;
      return child;
    },
    update,
    /** The user asks Varys something after "Hey Varys", and Varys answers. */
    converse(words: string, answer: string) {
      const at = Date.now() + 1;
      update({
        conversation: [
          ...state.conversation,
          { at, who: "you", text: words },
          { at, who: "varys", text: answer },
        ],
      });
    },
  };
}

export type FakeVarys = ReturnType<typeof fakeVarys>;

/**
 * A terminal that answers each question from `answers` in turn and shows every line as plain
 * text; `onWait` runs as each wait starts, to move Varys on as the user would.
 */
export function scripted(answers: unknown[], onWait: (text: string) => void = () => {}) {
  const shown: string[] = [];
  const prompter: Prompter = {
    paint: (text) => text,
    say: (text) => shown.push(text),
    done: (text) => shown.push(`✓ ${text}`),
    problem: (text, fix) => {
      shown.push(`! ${text}`);
      if (fix !== undefined) shown.push(`  ${fix}`);
    },
    note: (text) => shown.push(`- ${text}`),
    intro: (text) => shown.push(`┌ ${text}`),
    outro: (text) => shown.push(`└ ${text}`),
    heading: (text) => shown.push(`# ${text}`),
    select: async (question, choices) => {
      if (question !== "") shown.push(`? ${question}`);
      shown.push(...choices.map((choice) => `  ${choice.label}`));
      return answers.shift() as never;
    },
    multiSelect: async () => answers.shift() as never,
    toggles: async () => {},
    secret: async () => answers.shift() as string,
    text: async () => answers.shift() as string,
    enter: async () => answers.shift() as boolean,
    wait: async (text, task) => {
      shown.push(`… ${text}`);
      const pending = task(new AbortController().signal);
      setTimeout(() => onWait(text), 10);
      return pending;
    },
    progress: () => ({ update: () => {}, end: () => {} }),
    close: () => {},
  };
  return { prompter, shown };
}

import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import type { MovedToday } from "../../../src/chats/desktop-app.js";
import { type Prompter, skipped } from "../../../src/cli/wizard/prompts.js";
import { tryIt } from "../../../src/cli/wizard/try-it.js";
import type { ViewState } from "../../../src/control/control-protocol.js";

/** The computer's own microphone and speaker, on as Varys starts on a Mac. */
const sound = {
  microphone: { name: "Mac speakers and mic", on: true },
  speaker: { name: "Mac speakers and mic", on: true },
};

function view(overrides: Partial<ViewState> = {}): ViewState {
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

/** A running Varys whose state the test moves on. */
function fakeVarys(running = false) {
  let state = view();
  const watchers = new Set<(state: ViewState) => void>();
  let started = running;
  const said: string[] = [];
  const client = {
    sensors: async () => {
      if (!running) throw new Error("Varys isn't running.");
      return [];
    },
    say: async ({ text }: { text: string }) => {
      said.push(text);
      return {};
    },
    learn: async () => {
      throw new Error("Not part of trying Varys out.");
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
    start() {
      started = true;
      return child;
    },
    update(next: Partial<ViewState>) {
      state = { ...state, ...next };
      for (const watcher of watchers) watcher(state);
    },
  };
}

function scripted(answers: unknown[], onWait: (text: string) => void = () => {}) {
  const shown: string[] = [];
  const prompter: Prompter = {
    paint: (text) => text,
    say: (text) => shown.push(text),
    done: (text) => shown.push(`✓ ${text}`),
    problem: (text) => shown.push(`! ${text}`),
    note: (text) => shown.push(`- ${text}`),
    intro: (text) => shown.push(`┌ ${text}`),
    outro: (text) => shown.push(`└ ${text}`),
    heading: (text) => shown.push(`# ${text}`),
    select: async () => answers.shift() as never,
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

/** Moves Varys on as the user does each step: allows the camera, says Hey Varys, asks. */
function talkThrough(varys: ReturnType<typeof fakeVarys>) {
  return (text: string) => {
    if (text.startsWith("Click Allow camera")) {
      varys.update({
        places: [
          {
            id: "home",
            name: "Home",
            devices: { ...sound, camera: { name: "This computer", on: true } },
          },
        ],
      });
    } else if (text.startsWith('Say "Hey Varys"')) {
      varys.update({
        log: [
          {
            at: new Date().toISOString(),
            text: "heard Hey Varys on Mac speakers and mic, listening…",
          },
        ],
      });
    } else if (text.startsWith("Now ask")) {
      varys.update({
        conversation: [{ at: Date.now() + 1, who: "varys", text: "It's ten past nine." }],
      });
    }
  };
}

const step = (n: number) => `setup ${n} of 6`;

describe("trying Varys out at the end of setup", () => {
  it("starts Varys, opens the camera page, and waits for the camera, the hi and Hey Varys", async () => {
    const varys = fakeVarys();
    const opened: string[] = [];
    const { prompter, shown } = scripted([true, true], talkThrough(varys));
    const child = await tryIt(
      prompter,
      {
        startVarys: () => varys.start(),
        client: varys.client,
        openUrl: async (url) => {
          opened.push(url);
        },
        platform: "darwin",
      },
      { name: "User One", step, first: 5 },
    );
    expect(child).toBe(varys.child);
    expect(opened).toEqual(["http://localhost:8443/console/#setup"]);
    expect(varys.said).toEqual(["Hi User One, I'm Varys."]);
    expect(shown).toContain("✓ Varys is running");
    expect(shown).toContain("✓ Camera connected. Keep that tab open so Varys can see you.");
    expect(shown).toContain("✓ Varys heard you");
    expect(shown).toContain("✓ Varys: It's ten past nine.");
    expect(shown.some((line) => line.startsWith("macOS may ask"))).toBe(true);
    // Without the Claude desktop app, it says where the chat is.
    expect(shown.at(-1)).toContain("`varys today` opens it any time.");
  });

  it("ends by opening today's chat in the Claude app, once Varys lets go of it", async () => {
    const varys = fakeVarys();
    const results: MovedToday[] = [
      { ok: false, reason: "busy" },
      { ok: true, name: "Varys, Thursday Nov 12" },
    ];
    let tries = 0;
    const { prompter, shown } = scripted([true, true, true], talkThrough(varys));
    await tryIt(
      prompter,
      {
        startVarys: () => varys.start(),
        client: varys.client,
        openUrl: async () => {},
        platform: "darwin",
        openToday: async () => {
          tries += 1;
          return results.shift() ?? { ok: false, reason: "failed", detail: "no more" };
        },
        retryMs: 1,
      },
      { step, first: 5 },
    );
    expect(tries).toBe(2);
    expect(shown).toContain("… Opening today's chat…");
    expect(shown.at(-1)).toBe('✓ Today\'s chat is in the Claude app, as "Varys, Thursday Nov 12"');
  });

  it("leaves today's chat where it is when the user skips opening it", async () => {
    const varys = fakeVarys();
    let tries = 0;
    const { prompter, shown } = scripted([true, true, false], talkThrough(varys));
    await tryIt(
      prompter,
      {
        startVarys: () => varys.start(),
        client: varys.client,
        openUrl: async () => {},
        platform: "darwin",
        openToday: async () => {
          tries += 1;
          return { ok: true, name: "x" };
        },
      },
      { step, first: 5 },
    );
    expect(tries).toBe(0);
    expect(shown.at(-1)).toBe("- `varys today` opens it in the Claude app any time.");
  });

  it("uses a Varys that is already running and lets every step be skipped", async () => {
    const varys = fakeVarys(true);
    const { prompter, shown } = scripted([false, skipped]);
    prompter.wait = async () => skipped;
    const child = await tryIt(
      prompter,
      {
        startVarys: () => varys.start(),
        client: varys.client,
        openUrl: async () => {},
        platform: "linux",
      },
      { step, first: 5 },
    );
    expect(child).toBeUndefined();
    expect(shown).toContain(
      "- Varys is already running. To use what you just set, run `varys stop`, then start it again.",
    );
    expect(varys.said).toEqual(["Hi, I'm Varys."]);
    expect(shown).toContain(
      '- Say "Hey Varys" whenever you like; it also helps Varys learn your voice.',
    );
  });

  it("says why when Varys stops while starting", async () => {
    const varys = fakeVarys();
    const { prompter, shown } = scripted([]);
    const child = await tryIt(
      prompter,
      {
        startVarys: () => {
          setTimeout(() => {
            varys.child.stderr?.emit("data", Buffer.from("Error: port 8443 is in use\n"));
            varys.child.emit("exit", 1);
          }, 5);
          return varys.child;
        },
        client: varys.client,
        openUrl: async () => {},
        platform: "linux",
      },
      { step, first: 5 },
    );
    expect(child).toBeUndefined();
    expect(shown).toContain("! Varys stopped while starting:");
    expect(shown).toContain("Error: port 8443 is in use");
  });

  it("doesn't ask for Hey Varys when what hears it didn't download", async () => {
    const varys = fakeVarys(true);
    const { prompter, shown } = scripted([false, true]);
    await tryIt(
      prompter,
      {
        startVarys: () => varys.start(),
        client: varys.client,
        openUrl: async () => {},
        platform: "linux",
      },
      { step, first: 5, hears: false },
    );
    expect(shown).toContain("! Varys can't hear \"Hey Varys\" yet: what hears it didn't download.");
    expect(shown.some((line) => line.startsWith('… Say "Hey Varys"'))).toBe(false);
  });

  it("turns on a microphone and speaker in the console page when none is on", async () => {
    const varys = fakeVarys(true);
    varys.update({ places: [{ id: "home", name: "Home", devices: {} }] });
    const opened: string[] = [];
    const { prompter, shown } = scripted([false, true, true], (text) => {
      if (text.startsWith("Click Start camera and microphone")) {
        varys.update({ places: [{ id: "home", name: "Home", devices: sound }] });
      }
      talkThrough(varys)(text);
    });
    await tryIt(
      prompter,
      {
        startVarys: () => varys.start(),
        client: varys.client,
        openUrl: async (url) => {
          opened.push(url);
        },
        platform: "linux",
        soundWaitMs: 20,
      },
      { step, first: 5 },
    );
    expect(shown).toContain("! No microphone or speaker is on, so Varys can't hear you yet.");
    expect(opened).toEqual(["http://localhost:8443/console/#setup"]);
    expect(shown).toContain(
      "✓ Microphone and speaker on. Keep that tab open so Varys can hear and answer you.",
    );
    expect(varys.said).toEqual(["Hi, I'm Varys."]);
    expect(shown).toContain("✓ Varys heard you");
  });

  it("doesn't wait for Hey Varys without a microphone", async () => {
    const varys = fakeVarys(true);
    varys.update({
      places: [{ id: "home", name: "Home", devices: { speaker: sound.speaker } }],
    });
    const { prompter, shown } = scripted([false, false, true]);
    await tryIt(
      prompter,
      {
        startVarys: () => varys.start(),
        client: varys.client,
        openUrl: async () => {},
        platform: "linux",
        soundWaitMs: 20,
      },
      { step, first: 5 },
    );
    expect(shown).toContain("! No microphone is on, so Varys can't hear you yet.");
    expect(varys.said).toEqual(["Hi, I'm Varys."]);
    expect(shown).toContain(
      '- Varys can\'t hear "Hey Varys" without a microphone. Open the console any time and click Start camera and microphone.',
    );
    expect(shown.some((line) => line.startsWith('… Say "Hey Varys"'))).toBe(false);
  });
});

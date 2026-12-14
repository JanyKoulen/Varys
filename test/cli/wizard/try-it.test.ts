import { describe, expect, it } from "vitest";
import type { MovedToday } from "../../../src/chats/desktop-app.js";
import { skipped } from "../../../src/cli/wizard/prompts.js";
import { tryIt } from "../../../src/cli/wizard/try-it.js";
import { type FakeVarys, fakeVarys, scripted, sound } from "./fake-varys.js";

/** Moves Varys on as the user does each step: allows the camera, then asks a first question. */
function talkThrough(varys: FakeVarys) {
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
    } else if (text === "Say it out loud") {
      varys.converse("what can you help me with?", "I pass what you ask to Claude Code.");
    }
  };
}

const steps = { start: "step 5 of 6", sound: "step 6 of 6", camera: "step 7 of 6" };

describe("trying Varys out at the end of setup", () => {
  it("starts Varys, opens the camera page, checks the sound and has the user ask something", async () => {
    const varys = fakeVarys({ answers: ["Yes, I can."] });
    const opened: string[] = [];
    const { prompter, shown } = scripted([true], talkThrough(varys));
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
      { name: "Alex", steps },
    );
    expect(child).toBe(varys.child);
    expect(opened).toEqual(["http://localhost:8443/console/#setup"]);
    expect(shown).toContain("✓ Varys is running");
    expect(shown).toContain("✓ Camera connected. Keep that tab open so Varys can see you.");
    expect(varys.asked).toEqual(["Can you hear me, Alex?"]);
    expect(shown).toContain("# Sound check");
    expect(shown).toContain('✓ Varys heard: "what can you help me with?"');
    expect(shown.some((line) => line.startsWith("macOS may ask"))).toBe(true);
    // Without the Claude desktop app, it says where the chat is.
    expect(shown.some((line) => line.includes("`varys today` opens it any time."))).toBe(true);
    // The camera comes after the sound check.
    expect(shown.indexOf("# Camera")).toBeGreaterThan(shown.indexOf("# Sound check"));
  });

  it("ends by opening today's chat in the Claude app, once Varys lets go of it", async () => {
    const varys = fakeVarys({ answers: ["Yes."] });
    const results: MovedToday[] = [
      { ok: false, reason: "busy" },
      { ok: true, name: "Varys, Thursday Nov 12" },
    ];
    let tries = 0;
    const { prompter, shown } = scripted([true, true], talkThrough(varys));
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
      { steps },
    );
    expect(tries).toBe(2);
    expect(shown).toContain("… Opening today's chat…");
    expect(shown).toContain('✓ Today\'s chat is in the Claude app, as "Varys, Thursday Nov 12"');
  });

  it("leaves today's chat where it is when the user skips opening it", async () => {
    const varys = fakeVarys({ answers: ["Yes."] });
    let tries = 0;
    const { prompter, shown } = scripted([false, true], talkThrough(varys));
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
      { steps },
    );
    expect(tries).toBe(0);
    expect(shown).toContain("- `varys today` opens it in the Claude app any time.");
  });

  it("uses a Varys that is already running and lets every step be skipped", async () => {
    const varys = fakeVarys({ running: true });
    const { prompter, shown } = scripted([false]);
    prompter.wait = async () => skipped;
    const child = await tryIt(
      prompter,
      {
        startVarys: () => varys.start(),
        client: varys.client,
        openUrl: async () => {},
        platform: "linux",
      },
      { steps },
    );
    expect(child).toBeUndefined();
    expect(shown).toContain(
      "- Varys is already running. To use what you just set, run `varys stop`, then start it again.",
    );
    expect(shown).toContain('- Skipped. Say "Hey Varys" whenever you\'re ready.');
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
      { steps },
    );
    expect(child).toBeUndefined();
    expect(shown).toContain("! Varys stopped while starting:");
    expect(shown).toContain("Error: port 8443 is in use");
  });

  it("says why when Varys can't be started at all", async () => {
    const varys = fakeVarys();
    const { prompter, shown } = scripted([]);
    const child = await tryIt(
      prompter,
      {
        startVarys: () => {
          // A spawn that fails, e.g. once the Node it runs with is gone, sends no exit.
          setTimeout(() => varys.child.emit("error", new Error("spawn /usr/bin/node ENOENT")), 5);
          return varys.child;
        },
        client: varys.client,
        openUrl: async () => {},
        platform: "linux",
      },
      { steps },
    );
    expect(child).toBeUndefined();
    expect(shown).toContain("! Varys stopped while starting:");
    expect(shown).toContain("spawn /usr/bin/node ENOENT");
  });

  it("turns on a microphone and speaker in the console page when none is on", async () => {
    const varys = fakeVarys({ running: true, answers: ["Yes."] });
    varys.update({ places: [{ id: "home", name: "Home", devices: {} }] });
    const opened: string[] = [];
    const { prompter, shown } = scripted([true, false], (text) => {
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
      { steps },
    );
    expect(shown).toContain("! No microphone or speaker is on, so Varys can't hear you yet.");
    expect(opened).toEqual(["http://localhost:8443/console/#setup"]);
    expect(shown).toContain(
      "✓ Microphone and speaker on. Keep that tab open so Varys can hear and answer you.",
    );
    expect(shown).toContain('✓ Varys heard you: "Yes."');
  });

  it("says why the computer's own microphone and speaker didn't come on", async () => {
    const varys = fakeVarys({ answers: ["Yes."] });
    varys.update({ places: [{ id: "home", name: "Home", devices: {} }] });
    const { prompter, shown } = scripted([false, false]);
    await tryIt(
      prompter,
      {
        startVarys: () => {
          const child = varys.start();
          const say = (line: string) => child.stdout?.emit("data", Buffer.from(`${line}\n`));
          // Once the wizard listens, as Varys prints while it starts.
          setTimeout(() => {
            say("  Computer audio: Windows audio, without echo cancelling");
            say(
              "  Computer audio: could not open the microphone: another app is using it (error 4)",
            );
            say("  Computer audio is off: the microphone or speaker could not be opened");
          }, 1);
          return child;
        },
        client: varys.client,
        openUrl: async () => {},
        platform: "win32",
        soundWaitMs: 20,
      },
      { steps },
    );
    const problem = shown.indexOf("! No microphone or speaker is on, so Varys can't hear you yet.");
    expect(shown.slice(problem + 1, problem + 3)).toEqual([
      "Computer audio: could not open the microphone: another app is using it (error 4)",
      "Computer audio is off: the microphone or speaker could not be opened",
    ]);
  });

  it("only says hi, without a microphone to answer with", async () => {
    const varys = fakeVarys({ running: true });
    varys.update({
      places: [{ id: "home", name: "Home", devices: { speaker: sound.speaker } }],
    });
    const { prompter, shown } = scripted([false, true, false]);
    await tryIt(
      prompter,
      {
        startVarys: () => varys.start(),
        client: varys.client,
        openUrl: async () => {},
        platform: "linux",
        soundWaitMs: 20,
      },
      { steps },
    );
    expect(shown).toContain("! No microphone is on, so Varys can't hear you yet.");
    expect(varys.said).toEqual(["Hi, I'm Varys."]);
    expect(varys.asked).toEqual([]);
    expect(shown).toContain(
      "- Varys can't hear you without a microphone. Open the console any time and click Start camera and microphone.",
    );
    expect(shown).not.toContain("… Say it out loud");
  });
});

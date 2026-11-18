import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import {
  createPrompter,
  readKeys,
  skipped,
  WizardCancelled,
} from "../../../src/cli/wizard/prompts.js";

/** A terminal that types `keys`, one chunk each time the wizard waits for input. */
function terminal(...keys: string[]) {
  const input = new EventEmitter() as EventEmitter & {
    setRawMode(mode: boolean): void;
    resume(): void;
    pause(): void;
    raw: boolean;
  };
  input.raw = false;
  input.setRawMode = (mode) => {
    input.raw = mode;
  };
  let flowing = false;
  const feed = () => {
    setImmediate(() => {
      if (!flowing) return;
      const next = keys.shift();
      if (next === undefined) return;
      input.emit("data", Buffer.from(next));
      feed();
    });
  };
  input.resume = () => {
    flowing = true;
    feed();
  };
  input.pause = () => {
    flowing = false;
  };
  let written = "";
  const output = {
    columns: 80,
    write: (text: string) => {
      written += text;
    },
  };
  const prompter = createPrompter(input, output, "none");
  // What is on screen, without the codes that move the cursor.
  const screen = () => written.replace(new RegExp(`${"\u001b"}\\[[0-9;?]*[A-Za-z]`, "g"), "");
  return { input, prompter, screen };
}

describe("readKeys", () => {
  it("reads arrows, Enter, Esc, Backspace and Ctrl+C", () => {
    expect(readKeys("\x1b[A\x1b[B\r\x7f\x03")).toEqual([
      { name: "up" },
      { name: "down" },
      { name: "enter" },
      { name: "backspace" },
      { name: "cancel" },
    ]);
    expect(readKeys("\x1b")).toEqual([{ name: "escape" }]);
  });

  it("keeps a paste together and drops its markers", () => {
    expect(readKeys("\x1b[200~sk-abc123\x1b[201~\r\n")).toEqual([
      { name: "text", text: "sk-abc123" },
      { name: "enter" },
    ]);
  });

  it("ignores other function keys", () => {
    expect(readKeys("a\x1b[3~b\x1b[C")).toEqual([
      { name: "text", text: "a" },
      { name: "text", text: "b" },
    ]);
  });
});

describe("prompts", () => {
  it("picks with the arrows and leaves only the pick on screen", async () => {
    const { prompter, screen } = terminal("\x1b[B", "\r");
    const value = await prompter.select("Which?", [
      { value: "a", label: "First" },
      { value: "b", label: "Second", detail: "the other one" },
    ]);
    expect(value).toBe("b");
    expect(screen()).toContain("› Second");
  });

  it("skips with Esc", async () => {
    const { prompter } = terminal("\x1b");
    expect(await prompter.select("Which?", [{ value: 1, label: "One" }])).toBe(skipped);
  });

  it("hides a secret behind dots", async () => {
    const { prompter, screen } = terminal("sk-se", "cret\x7fT", "\r");
    expect(await prompter.secret("Key:")).toBe("sk-secreT");
    expect(screen()).not.toContain("sk-se");
    expect(screen()).toContain("•••••••••");
  });

  it("keeps the suggested text on Enter", async () => {
    const { prompter } = terminal("\r");
    expect(await prompter.text("Name:", "User One")).toBe("User One");
    const typed = terminal("Sam", "\r");
    expect(await typed.prompter.text("Name:", "User One")).toBe("Sam");
  });

  it("stops the wizard on Ctrl+C and gives the terminal back", async () => {
    const { prompter, input } = terminal("\x03");
    await expect(prompter.enter("Press Enter")).rejects.toThrow(WizardCancelled);
    prompter.close();
    expect(input.raw).toBe(false);
  });

  it("wraps a long problem so it lines up under its start, never mid-word", () => {
    const { prompter, screen } = terminal();
    prompter.problem(
      "Couldn't download the wake word, speech detector and voice recognition: couldn't find github.com: is this computer online?",
    );
    const lines = screen().trimEnd().split("\n");
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(80);
    expect(lines[1]).toMatch(/^│ {4}\S/);
    expect(lines.map((line) => line.slice(1).trim()).join(" ")).toBe(
      "! Couldn't download the wake word, speech detector and voice recognition: couldn't find github.com: is this computer online?",
    );
  });

  it("says Varys's own output without the terminal codes in it", () => {
    // Everything written, codes and all.
    let written = "";
    const output = {
      columns: 80,
      write: (text: string) => {
        written += text;
      },
    };
    const { input } = terminal();
    const prompter = createPrompter(input, output, "none");
    prompter.say("Error: \u001b]52;c;cm0gLXJmIH4=\u0007port \u001b[31m8443\u001b[0m is in use\r");
    prompter.problem("heard \u001b[2Jsomething");
    expect(written).toBe("│  Error: port 8443 is in use\n│  ! heard something\n");
  });

  it("wraps a list item under its text, not under the dot", () => {
    const { prompter, screen } = terminal();
    prompter.say(
      "· adds the Varys plugin to Claude Code, so its chats can talk to you out loud, and more words to wrap",
      "quiet",
    );
    const lines = screen().trimEnd().split("\n");
    expect(lines.length).toBeGreaterThan(1);
    expect(lines[0]).toMatch(/^│ {2}· adds/);
    expect(lines[1]).toMatch(/^│ {4}\S/);
  });

  it("ticks with Space and takes the ticked ones on Enter, passing over what can't be picked", async () => {
    const { prompter, screen } = terminal(" ", "\x1b[B", " ", "\x1b[B", " ", "\r");
    const picked = await prompter.multiSelect(
      "",
      [
        { value: "claude", label: "Claude Code" },
        { value: "opencode", label: "OpenCode", detail: "not installed", disabled: true },
        { value: "codex", label: "Codex" },
      ],
      ["claude"],
    );
    // Claude Code was ticked and Space unticked it; Down passed over OpenCode to Codex, ticked
    // with Space; the last Down wrapped round to Claude Code, ticked again.
    expect(picked).toEqual(["claude", "codex"]);
    expect(screen()).toContain("› Claude Code, Codex");
  });

  it("keeps a list of switches up while Enter acts on them, drawn again as they change", async () => {
    const { prompter, screen } = terminal("\r", "\x1b[B", "\r");
    let microphone = false;
    const acted: string[] = [];
    await prompter.toggles({
      rows: () => [
        {
          value: "microphone",
          group: "To hear you",
          label: "Microphone",
          state: microphone ? "on" : "off",
          status: microphone ? "on" : "off",
          detail: 'hears "Hey Varys"',
          ...(microphone ? {} : { action: "Enter asks macOS" }),
        },
        { value: "camera", label: "Camera", state: "unknown", status: "in Chrome", detail: "" },
      ],
      act: async (value) => {
        acted.push(value);
        microphone = true;
      },
      leave: "Continue",
    });
    // Enter turned the microphone on; Down passed over the camera, which has nothing to do, to
    // Continue, and Enter there left.
    expect(acted).toEqual(["microphone"]);
    expect(screen()).toContain("To hear you");
    expect(screen()).toContain('○ Microphone  off        hears "Hey Varys"');
    expect(screen()).toContain('● Microphone  on         hears "Hey Varys"');
    expect(screen()).toContain("Enter asks macOS · ↑↓ to move · Esc continues");
  });

  it("stops waiting on a switch with Esc, and leaves with the next", async () => {
    const { prompter, screen } = terminal("\r", "\x1b", "\x1b");
    let stopped = false;
    await prompter.toggles({
      rows: () => [
        {
          value: "screen",
          label: "Screen Recording",
          state: "unknown",
          status: "not asked",
          detail: "",
          action: "Enter asks macOS",
          busy: "Answer macOS's question",
        },
      ],
      act: (_value, signal) =>
        new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => {
            stopped = true;
            resolve();
          }),
        ),
      leave: "Continue",
    });
    expect(stopped).toBe(true);
    expect(screen()).toContain("Answer macOS's question  Esc stops waiting");
  });

  it("starts a select on the first choice that can be picked", async () => {
    const { prompter } = terminal("\r");
    const value = await prompter.select("", [
      { value: "gone", label: "Gone", disabled: true },
      { value: "here", label: "Here" },
    ]);
    expect(value).toBe("here");
  });

  it("puts one bare rail after the intro, whatever comes next", () => {
    const first = terminal();
    first.prompter.intro("one part");
    first.prompter.heading("Your name");
    expect(first.screen()).toMatch(/one part\n│\n◆ {2}Your name/);
    const second = terminal();
    second.prompter.intro("eyes, ears and a voice");
    second.prompter.say("Setup takes a few minutes.");
    expect(second.screen()).toMatch(/voice\n│\n│ {2}Setup takes/);
  });

  it("puts every detail under its label when one doesn't fit beside it", async () => {
    const { prompter, screen } = terminal(" ", "\r");
    const picked = prompter.multiSelect("", [
      {
        value: "greet",
        label: "Greet me when I sit down",
        detail: "says welcome back when you walk in, and what happened while you were away",
      },
      { value: "mail", label: "Every 30 minutes", detail: "tells you about important new email" },
    ]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(screen()).toMatch(
      /◼ Greet me when I sit down\n│ {4}says welcome back when you walk in, and what happened while you were away\n/,
    );
    expect(screen()).not.toContain("…");
    expect(await picked).toEqual(["greet"]);
    expect(screen()).toMatch(/│ {2}› Greet me when I sit down\n$/);
  });

  it("folds a finished step to its heading, its results and its answer", async () => {
    const { prompter, screen } = terminal("\r");
    prompter.intro("eyes, ears and a voice");
    prompter.heading("Which voice?", "step 1 of 2");
    prompter.say("A long explanation that only matters while the question is open.");
    await prompter.select("", [{ value: "local", label: "On this computer" }]);
    prompter.done("Varys speaks on this computer");
    prompter.heading("Your name", "step 2 of 2");
    prompter.outro("Varys is set up.");
    // The fold redraws the step from its heading down, so the screen ends with it folded.
    const folded = screen().slice(screen().lastIndexOf("◇  Which voice?"));
    expect(folded).toContain("◇  Which voice?");
    expect(folded).toContain("› On this computer");
    expect(folded).toContain("✓ Varys speaks on this computer");
    expect(folded).not.toContain("A long explanation");
    expect(screen()).toContain("┌  ▓▒░ V A R Y S ░▒▓  eyes, ears and a voice");
    expect(screen().trimEnd().endsWith("└  Varys is set up.")).toBe(true);
  });

  it("leaves a step unfolded when it no longer fits on screen", () => {
    let written = "";
    const { input } = terminal();
    const prompter = createPrompter(
      input,
      { columns: 80, rows: 4, write: (text: string) => (written += text) },
      "none",
    );
    prompter.heading("Checking this computer");
    prompter.say("one");
    prompter.say("two");
    prompter.say("three");
    prompter.heading("Next");
    expect(written).not.toContain("◇");
    expect(written).toContain("│  two");
  });
});

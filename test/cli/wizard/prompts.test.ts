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
    expect(lines[1]).toMatch(/^ {4}\S/);
    expect(lines.map((line) => line.trim()).join(" ")).toBe(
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
    expect(written).toBe("  Error: port 8443 is in use\n  ! heard something\n");
  });

  it("wraps a list item under its text, not under the dot", () => {
    const { prompter, screen } = terminal();
    prompter.say(
      "· adds the Varys plugin to Claude Code, so its chats can talk to you out loud, and more words to wrap",
      "quiet",
    );
    const lines = screen().trimEnd().split("\n");
    expect(lines.length).toBeGreaterThan(1);
    expect(lines[0]).toMatch(/^ {2}· adds/);
    expect(lines[1]).toMatch(/^ {4}\S/);
  });
});

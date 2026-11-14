import { describe, expect, it } from "vitest";
import type { MacPermission } from "../../../src/agents/mac-access.js";
import { type MacSwitches, macPermissionsStep } from "../../../src/cli/wizard/mac-permissions.js";
import type { Prompter } from "../../../src/cli/wizard/prompts.js";

type Id = MacPermission["id"];

function scripted(answers: unknown[]) {
  const shown: string[] = [];
  const next = (question: string) => {
    shown.push(`? ${question}`);
    if (answers.length === 0) throw new Error(`No answer left for "${question}"`);
    return answers.shift();
  };
  const prompter = {
    paint: (text: string) => text,
    say: (text: string) => shown.push(text),
    done: (text: string) => shown.push(`✓ ${text}`),
    problem: (text: string) => shown.push(`! ${text}`),
    note: (text: string) => shown.push(`- ${text}`),
    heading: (text: string) => shown.push(`# ${text}`),
    select: async (question: string) => next(question),
    enter: async (question: string) => next(question),
  } as unknown as Prompter;
  return { prompter, shown };
}

function switches(
  state: Partial<Record<Id, boolean>>,
  afterEnter: Partial<Record<Id, boolean>> = {},
) {
  const opened: string[] = [];
  let entered = false;
  const value = (id: Id) => (entered && id in afterEnter ? afterEnter[id] : state[id]);
  const s: MacSwitches = {
    check: async (id) => (id === "automation" ? undefined : value(id)),
    ask: async (id) => value(id),
    openPage: async (url) => {
      opened.push(url);
      entered = true;
    },
  };
  return { switches: s, opened };
}

const env = { TERM_PROGRAM: "Apple_Terminal" };

describe("macPermissionsStep", () => {
  it("shows what is on and asks nothing for it", async () => {
    const { prompter, shown } = scripted([]);
    const { switches: s } = switches({
      accessibility: true,
      automation: true,
      screen: true,
      files: true,
    });
    await macPermissionsStep(prompter, env, s);
    expect(shown).toContain(
      "✓ Accessibility: on. Varys's chats can read what your apps show and press buttons and keys in them",
    );
    expect(shown.some((line) => line.startsWith("?"))).toBe(false);
  });

  it("turns on what the user picks, opening the settings page and checking it took", async () => {
    // Accessibility: yes, then Enter once it is on. Screen: not now. Files: yes, Enter.
    const { prompter, shown } = scripted([true, true, false, true, true]);
    const { switches: s, opened } = switches(
      { accessibility: false, automation: true, screen: false, files: false },
      { accessibility: true, files: false },
    );
    await macPermissionsStep(prompter, env, s);
    expect(opened).toContain(
      "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
    );
    expect(shown).toContain(
      "In the System Settings page that opened, turn on Terminal in System Settings > Privacy & Security > Accessibility.",
    );
    expect(shown).toContain(
      "✓ Accessibility: on. Varys's chats can read what your apps show and press buttons and keys in them",
    );
    expect(shown).toContain(
      "- Screen & System Audio Recording: left off. `varys permissions` turns it on later.",
    );
    // Full Disk Access counts only once Terminal is opened again.
    expect(shown).toContain(
      "- Full Disk Access: macOS uses it once you quit Terminal and open it again.",
    );
    expect(shown.at(-1)).toBe(
      "Quit Terminal and open it again after setup, so Full Disk Access can take effect.",
    );
  });

  it("says plainly when a switch stays off", async () => {
    const { prompter, shown } = scripted([true, false]);
    const { switches: s } = switches({
      accessibility: false,
      automation: true,
      screen: true,
      files: true,
    });
    await macPermissionsStep(prompter, env, s);
    expect(shown).toContain("! Accessibility is still off.");
  });
});

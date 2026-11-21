import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MacPermission, MicrophoneAccess } from "../../../../src/agents/mac-access.js";
import type { Prompter, Toggle } from "../../../../src/cli/wizard/prompts.js";
import { type MacSwitches, permissionsStep } from "../../../../src/cli/wizard/steps/permissions.js";

type Id = MacPermission["id"];

/** A prompter that presses Enter on `presses` in order, and keeps what it showed. */
function scripted(presses: string[], answers: unknown[] = []) {
  const shown: string[] = [];
  const lists: string[][] = [];
  const list = (rows: Toggle<string>[]) =>
    rows.map((row) => `${row.label}: ${row.status}${row.action ? ` (${row.action})` : ""}`);
  const prompter = {
    paint: (text: string) => text,
    heading: (text: string, step?: string) => shown.push(`# ${text}${step ? ` (${step})` : ""}`),
    say: (text: string) => shown.push(text),
    done: (text: string) => shown.push(`✓ ${text}`),
    note: (text: string) => shown.push(`- ${text}`),
    problem: (text: string) => shown.push(`! ${text}`),
    select: async (question: string) => {
      shown.push(`? ${question}`);
      return answers.shift();
    },
    toggles: async (options: {
      rows: () => Toggle<string>[];
      act: (value: string, signal: AbortSignal) => Promise<void>;
      refresh?: () => Promise<void>;
    }) => {
      lists.push(list(options.rows()));
      for (const press of presses) {
        await options.act(press, new AbortController().signal);
        await options.refresh?.();
      }
      lists.push(list(options.rows()));
    },
  } as unknown as Prompter;
  return { prompter, shown, lists };
}

/** The Mac's switches as `state` says, with `afterPage` taking over once a page was opened. */
function mac(
  state: Partial<Record<Id, boolean>>,
  options: { afterPage?: Partial<Record<Id, boolean>>; microphone?: MicrophoneAccess } = {},
) {
  const opened: string[] = [];
  const asked: string[] = [];
  let microphone = options.microphone ?? "unasked";
  const value = (id: Id) =>
    opened.length > 0 && options.afterPage !== undefined && id in options.afterPage
      ? options.afterPage[id]
      : state[id];
  const switches: MacSwitches = {
    check: async (id) => (id === "automation" ? undefined : value(id)),
    ask: async (id) => {
      asked.push(id);
      return value(id);
    },
    microphone: async () => microphone,
    askMicrophone: async (helper) => {
      asked.push(`microphone with ${helper}`);
      microphone = "allowed";
      return true;
    },
    openPage: async (url) => {
      opened.push(url);
    },
  };
  return { switches, opened, asked };
}

describe("permissionsStep", () => {
  let dir: string;
  let configPath: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "varys-permissions-"));
    configPath = join(dir, "config.json");
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const env = { TERM_PROGRAM: "Apple_Terminal" };
  const saved = async () => JSON.parse(await readFile(configPath, "utf8"));

  it("shows every switch with its state and why, and what Enter does for each", async () => {
    const { prompter, shown, lists } = scripted([]);
    const { switches } = mac({ accessibility: true, screen: false, files: false });
    await permissionsStep(
      prompter,
      { env, configPath, platform: "darwin", helper: "/bin/varys-audio", switches },
      { step: "step 5 of 7" },
    );
    expect(shown[0]).toBe("# Permissions (step 5 of 7)");
    expect(lists[0]).toEqual([
      "Microphone: not asked (Enter asks macOS)",
      "Camera: in Chrome",
      "Accessibility: on",
      "Automation: not asked (Enter asks macOS)",
      "Screen Recording: off (Enter asks macOS)",
      "Full Disk Access: off (Enter opens System Settings)",
      "Ask me out loud: on (Enter turns it off)",
    ]);
    expect(shown).toContain("✓ On: Accessibility");
    expect(shown).toContain("- macOS asks for the microphone when Varys first listens.");
    expect(shown).toContain(
      "- Left off: Automation, Screen Recording and Full Disk Access. `varys permissions` changes it.",
    );
  });

  it("asks macOS on purpose, opens System Settings when it says no, and follows it there", async () => {
    const { prompter, shown, lists } = scripted([
      "microphone",
      "accessibility",
      "screen",
      "approvals",
    ]);
    const { switches, opened, asked } = mac(
      { accessibility: false, screen: false, files: false },
      { afterPage: { accessibility: true } },
    );
    await permissionsStep(prompter, {
      env,
      configPath,
      platform: "darwin",
      helper: "/bin/varys-audio",
      switches,
    });
    expect(asked).toEqual(["microphone with /bin/varys-audio", "accessibility", "screen"]);
    expect(opened).toEqual([
      "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
      "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
    ]);
    // Accessibility came on in System Settings; Screen Recording counts once Terminal reopens.
    expect(lists[1]).toContain("Accessibility: on");
    expect(lists[1]).toContain("Screen Recording: after reopen (Enter opens System Settings)");
    expect(shown).toContain("✓ On: Microphone and Accessibility");
    expect(shown).toContain(
      "- Quit Terminal and open it again, so Screen Recording can take effect. macOS gives it to the app this terminal runs in, Terminal, not to Varys.",
    );
    expect(shown).toContain(
      "- Risky steps wait on the chat's own screen; Varys doesn't ask out loud",
    );
    expect((await saved()).conversation.spokenApprovals).toBe(false);
  });

  it("leaves the microphone to Chrome when Varys doesn't hear through the Mac", async () => {
    const { prompter, lists } = scripted([]);
    const { switches } = mac({}, { microphone: "denied" });
    await permissionsStep(prompter, { env, configPath, platform: "darwin", switches });
    expect(lists[0]?.[0]).toBe("Microphone: in Chrome");
  });

  it("asks only about spoken approvals elsewhere, keeping the answer", async () => {
    const { prompter, shown } = scripted([], [false]);
    await permissionsStep(prompter, { env: {}, configPath, platform: "linux" });
    expect(shown).toContain(
      "? When a chat wants to do something risky, should Varys ask you out loud?",
    );
    expect((await saved()).conversation.spokenApprovals).toBe(false);
  });
});

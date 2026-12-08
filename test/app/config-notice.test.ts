import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createConfigNotice } from "../../src/app/config-notice.js";
import { lastGoodConfigPath, loadConfig } from "../../src/setup/config.js";
import { ConfigError } from "../../src/setup/config-error.js";

function notice(answers: string[], agent = true) {
  const asked: string[] = [];
  const said: string[] = [];
  const handed: string[] = [];
  const it = createConfigNotice({
    ask: async (question) => {
      asked.push(question);
      return answers.shift() ?? "";
    },
    say: async (text) => {
      said.push(text);
    },
    ...(agent
      ? {
          handToAgent: async (request: string) => {
            handed.push(request);
            return true;
          },
        }
      : {}),
    file: "/home/ann/.varys/config.json",
    lastGood: "/home/ann/.varys/config.last-good.json",
    log: () => {},
  });
  return { notice: it, asked, said, handed };
}

const mistake = "config.json isn't valid JSON: a comma is missing on line 4.";

describe("a mistake in config.json, said out loud", () => {
  it("says nothing while the file is right", async () => {
    const t = notice([]);
    expect(await t.notice.afterConversation("phone")).toBe(false);
    expect(t.asked).toEqual([]);
  });

  it("asks after a conversation, and has Varys's agent fix it on a yes", async () => {
    const t = notice(["yes please"]);
    t.notice.problem(mistake);
    expect(await t.notice.afterConversation("phone")).toBe(true);
    expect(t.asked).toEqual([
      "By the way, my settings file has a mistake, so I'm using the settings that worked before. Want me to fix it?",
    ]);
    expect(t.handed).toHaveLength(1);
    expect(t.handed[0]).toContain("/home/ann/.varys/config.json");
    expect(t.handed[0]).toContain(JSON.stringify(mistake));
    // Asked once: the agent is on it.
    expect(await t.notice.afterConversation("phone")).toBe(false);
  });

  it("keeps a no, asks once more when nobody answered, and asks again about a new mistake", async () => {
    const t = notice(["", "", "", "no"]);
    t.notice.problem(mistake);
    await t.notice.afterConversation("phone");
    await t.notice.afterConversation("phone");
    expect(await t.notice.afterConversation("phone")).toBe(false);
    expect(t.asked).toHaveLength(2);
    t.notice.problem("config.json has problems: places.home.speaker must be text");
    await t.notice.afterConversation("phone");
    await t.notice.afterConversation("phone");
    expect(t.said).toEqual(["Okay, I'll keep using the settings from before."]);
    expect(t.handed).toEqual([]);
    // Fixed: nothing more to say.
    t.notice.problem(undefined);
    expect(await t.notice.afterConversation("phone")).toBe(false);
  });

  it("without an agent of its own, says who can fix it", async () => {
    const t = notice([], false);
    t.notice.problem(mistake);
    await t.notice.afterConversation("phone");
    expect(t.said).toEqual([
      "By the way, my settings file has a mistake, so I'm using the settings that worked before. Your coding agent can fix it.",
    ]);
    expect(t.asked).toEqual([]);
  });
});

describe("loading config.json", () => {
  it("keeps the last copy that worked, and runs on it when the file has a mistake", async () => {
    const folder = await mkdtemp(join(tmpdir(), "varys-config-"));
    try {
      const path = join(folder, "config.json");
      await writeFile(path, JSON.stringify({ conversation: { userName: "Ann" } }));
      const good = await loadConfig(path);
      expect(good.mistake).toBeUndefined();
      expect(JSON.parse(await readFile(lastGoodConfigPath(path), "utf8"))).toEqual({
        conversation: { userName: "Ann" },
      });

      // An edit leaves a comma out.
      await writeFile(path, '{ "conversation": { "userName": "Ann" "tone": "dry" } }');
      const broken = await loadConfig(path);
      expect(broken.mistake).toMatch(/config\.json/);
      expect(broken.config.conversation.userName).toBe("Ann");
      // The copy that worked stays the one that worked.
      expect(JSON.parse(await readFile(lastGoodConfigPath(path), "utf8"))).toEqual({
        conversation: { userName: "Ann" },
      });

      // A setting that doesn't check out counts as a mistake too.
      await writeFile(path, JSON.stringify({ conversation: { quietSeconds: "long" } }));
      expect((await loadConfig(path)).mistake).toMatch(/quietSeconds/);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it("fails as before when no copy ever worked", async () => {
    const folder = await mkdtemp(join(tmpdir(), "varys-config-"));
    try {
      const path = join(folder, "config.json");
      await writeFile(path, "{ nope");
      await expect(loadConfig(path)).rejects.toBeInstanceOf(ConfigError);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});

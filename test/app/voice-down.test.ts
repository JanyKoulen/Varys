import { describe, expect, it } from "vitest";
import { createVoiceDown } from "../../src/app/voice-down.js";
import type { KeyCheck } from "../../src/setup/key-check.js";

function setup(check: KeyCheck) {
  let at = 0;
  let checks = 0;
  const shown: string[] = [];
  const voiceDown = createVoiceDown({
    checkKey: async () => {
      checks += 1;
      return check;
    },
    warn: (line) => shown.push(line),
    now: () => at,
  });
  return {
    voiceDown,
    shown,
    checks: () => checks,
    later: (ms: number) => {
      at += ms;
    },
  };
}

describe("why the live voice can't hear the user", () => {
  it("says a key OpenAI turned down is the problem, and how to give a new one", async () => {
    const t = setup({ ok: false, rejected: true, detail: "HTTP 401" });
    expect(await t.voiceDown("could_not_connect")).toBe(
      "I can't hear you: OpenAI turned down my API key. Run varys setup in a terminal to give me a new one.",
    );
    expect(t.shown).toEqual([
      "The live voice couldn't connect: OpenAI turned down the API key (HTTP 401). Run `varys setup` to set a new one.",
    ]);
  });

  it("tells a computer that is offline from a key that doesn't work", async () => {
    const t = setup({
      ok: false,
      rejected: false,
      detail: "couldn't find api.openai.com: is this computer online?",
    });
    expect(await t.voiceDown("could_not_connect")).toBe(
      "I can't hear you: I can't reach OpenAI. Check this computer's internet connection.",
    );
    expect(t.shown).toEqual([
      "The live voice couldn't connect: couldn't find api.openai.com: is this computer online?",
    ]);
  });

  it("says OpenAI is having trouble when it answers with an error", async () => {
    const t = setup({ ok: false, rejected: false, detail: "HTTP 503", status: 503 });
    expect(await t.voiceDown("could_not_connect")).toBe(
      "I can't hear you: OpenAI isn't answering properly right now. Try again in a minute.",
    );
    expect(t.shown[0]).toContain("OpenAI answered HTTP 503");
    expect(t.shown[0]).toContain("https://status.openai.com");
  });

  it("says to try again when the key and the network both work", async () => {
    const t = setup({ ok: true });
    expect(await t.voiceDown("could_not_connect")).toBe(
      "I can't hear you: OpenAI's live voice didn't answer. Try again in a minute.",
    );
    expect(t.shown[0]).toContain("the key and the internet connection work");
  });

  it("needs no check when OpenAI said why it turned the session down", async () => {
    const t = setup({ ok: true });
    expect(await t.voiceDown("out_of_credit")).toBe(
      "I can't hear you: the OpenAI account is out of credit. Add some on OpenAI's billing page, then say Hey Varys again.",
    );
    expect(t.shown[0]).toContain("https://platform.openai.com/settings/organization/billing");
    expect(await t.voiceDown("key_rejected")).toContain("OpenAI turned down my API key");
    expect(t.checks()).toBe(0);
  });

  it("says the connection dropped, and to wake it again, when the key and the network work", async () => {
    const t = setup({ ok: true });
    expect(await t.voiceDown("connection_lost")).toBe(
      "I lost my connection to OpenAI. Say Hey Varys to start again.",
    );
    expect(t.shown).toEqual([
      'The live voice lost its connection to OpenAI; the key and the internet connection work. Say "Hey Varys" to start again.',
    ]);
  });

  it("says the network is down when the connection dropped with it", async () => {
    const t = setup({
      ok: false,
      rejected: false,
      detail: "couldn't find api.openai.com: is this computer online?",
    });
    expect(await t.voiceDown("connection_lost")).toBe(
      "I can't hear you: I can't reach OpenAI. Check this computer's internet connection.",
    );
  });

  it("says nothing for an ending that needs no word", async () => {
    const t = setup({ ok: true });
    expect(await t.voiceDown("closed")).toBeUndefined();
    expect(await t.voiceDown("close_requested")).toBeUndefined();
    expect(t.checks()).toBe(0);
    expect(t.shown).toEqual([]);
  });

  it("checks once for wakes close together, and shows a line again only after a while", async () => {
    const t = setup({ ok: false, rejected: true, detail: "HTTP 401" });
    await t.voiceDown("could_not_connect");
    t.later(5_000);
    await t.voiceDown("could_not_connect");
    expect(t.checks()).toBe(1);
    expect(t.shown).toHaveLength(1);
    t.later(10 * 60_000);
    await t.voiceDown("could_not_connect");
    expect(t.checks()).toBe(2);
    expect(t.shown).toHaveLength(2);
  });
});

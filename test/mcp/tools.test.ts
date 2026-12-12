import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type { ControlClient } from "../../src/control/control-client.js";
import type { WhenRequest } from "../../src/control/control-protocol.js";
import { type Caller, callTool, offeredTo, toolListing, tools } from "../../src/mcp/tools.js";

const userSession: Caller = {
  from: "Claude",
  agent: undefined,
  checkIn: undefined,
  userSession: true,
  userTools: true,
  takesMessages: async () => false,
};

describe("Varys's MCP tools", () => {
  it("describes each tool's arguments from the same schema that checks them", () => {
    const say = toolListing(tools.find((tool) => tool.name === "say") as (typeof tools)[number]);
    expect(say.inputSchema).toEqual({
      type: "object",
      properties: {
        text: { type: "string", description: "What to say" },
        device: { type: "string", description: "Speaker device id; omit for the default" },
        urgency: {
          type: "string",
          enum: ["reply", "update", "fyi"],
          description: expect.stringContaining("reply (default)"),
        },
      },
      required: ["text"],
      additionalProperties: false,
    });
  });

  it("lists an argument with a default as optional, with its default", () => {
    const watch = toolListing(
      tools.find((tool) => tool.name === "watch") as (typeof tools)[number],
    );
    expect(watch.inputSchema.required).toEqual(["seconds"]);
    expect(watch.inputSchema.properties).toMatchObject({
      frames: { type: "integer", minimum: 0, default: 4 },
    });
  });

  it("gives every tool a plain object schema an agent can fill in", () => {
    for (const tool of tools) {
      const { inputSchema } = toolListing(tool);
      expect(inputSchema.type, tool.name).toBe("object");
      expect(inputSchema.additionalProperties, tool.name).toBe(false);
      expect(inputSchema).not.toHaveProperty("$schema");
    }
  });

  it("offers hand-on tools only to Varys's own runs, and emit only to the user's sessions", () => {
    const names = (user: boolean) =>
      tools.filter((tool) => offeredTo(tool, user)).map((tool) => tool.name);
    expect(names(true)).toContain("emit");
    expect(names(true)).not.toContain("handoff");
    // Only a session the user opened is on Varys's list under a name it can change.
    expect(names(false)).not.toContain("checkin");
    expect(names(false)).toEqual(expect.arrayContaining(["handoff", "open_chat", "tell"]));
    expect(names(false)).not.toContain("emit");
  });

  it("lists in docs/agents.md exactly the tools a session the user opened gets", async () => {
    const doc = await readFile(new URL("../../docs/agents.md", import.meta.url), "utf8");
    const section = doc.slice(doc.indexOf("## 1."), doc.indexOf("## 2."));
    const listed = [...section.matchAll(/^\| `([a-z_]+)` \|/gm)].map((match) => match[1]);
    const offered = tools.filter((tool) => offeredTo(tool, true)).map((tool) => tool.name);
    expect(listed.sort()).toEqual(offered.sort());
  });

  it("drops arguments it doesn't know, as agents sometimes add their own", async () => {
    const said: unknown[] = [];
    const client = {
      async say(request: unknown) {
        said.push(request);
        return {};
      },
    } as unknown as ControlClient;
    const result = await callTool(client, "say", { text: "Hi.", mood: "cheerful" }, userSession);
    expect(result).toEqual({ content: [{ type: "text", text: "Said it." }] });
    expect(said).toEqual([{ text: "Hi." }]);
  });

  it("takes an empty device as the default one, as agents sometimes send it", async () => {
    const said: unknown[] = [];
    const client = {
      async say(request: unknown) {
        said.push(request);
        return {};
      },
    } as unknown as ControlClient;
    const result = await callTool(client, "say", { text: "Hi.", device: " " }, userSession);
    expect(result).toEqual({ content: [{ type: "text", text: "Said it." }] });
    expect(said).toEqual([{ text: "Hi." }]);
  });

  it("tells the agent when its line wasn't said yet, and when it will be", async () => {
    const withHeld = (held: string | undefined) =>
      ({
        async say() {
          return held === undefined ? {} : { held };
        },
      }) as unknown as ControlClient;
    const said = async (held: string | undefined) => {
      const result = await callTool(withHeld(held), "say", { text: "Done." }, userSession);
      return result.content[0]?.type === "text" ? result.content[0].text : "";
    };
    expect(await said(undefined)).toBe("Said it.");
    expect(await said("pause")).toContain("at the next pause");
    // Nobody in view: the agent knows it wasn't heard, and can leave it in its reply too.
    expect(await said("away")).toContain("Nobody is in view");
    expect(await said("away")).toContain("your reply");
    expect(await said("asked")).toContain("checks in");
    expect(await said("busy")).toContain("as soon as");
    // Not the moment for it: kept for when the user next walks in, and the agent knows.
    expect(await said("back")).toContain("next walk in");
    expect(await said("back")).toContain("your reply");
  });

  it("says what calling off a wait stopped, or what Varys still waits for", async () => {
    const answers = (stopped: { say?: string }[], left: string[]) =>
      ({
        async cancelWhen() {
          return stopped;
        },
        async watches() {
          return left.map((event) => ({ event }));
        },
      }) as unknown as ControlClient;
    const cancel = async (client: ControlClient) => {
      const result = await callTool(
        client,
        "when",
        { event: "doorbell", cancel: true },
        userSession,
      );
      return result.content[0]?.type === "text" ? result.content[0].text : "";
    };
    expect(await cancel(answers([{}], []))).toBe("Stopped waiting for doorbell.");
    expect(await cancel(answers([{ say: "Door" }, { say: "Someone's here" }], []))).toBe(
      `Stopped waiting for doorbell; Varys won't say "Door" or "Someone's here".`,
    );
    expect(await cancel(answers([{ say: "Someone's at the door." }], []))).toBe(
      `Stopped waiting for doorbell; Varys won't say "Someone's at the door."`,
    );
    expect(await cancel(answers([], []))).toBe(
      "Varys wasn't waiting for doorbell, or for anything else.",
    );
    // Each event once, however many waits there are for it.
    expect(await cancel(answers([], ["knock", "knock", "lights_on"]))).toBe(
      "Varys wasn't waiting for doorbell. It waits for: knock, lights_on.",
    );
  });

  it("asks for a spoken line or something to do when nothing could follow a wait otherwise", async () => {
    const result = await callTool({} as ControlClient, "when", { event: "doorbell" }, userSession);
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({
      text: expect.stringContaining("Give say or action"),
    });
  });

  /** A client that keeps what `when` was asked, and answers with it as the wait. */
  function waiting() {
    const asked: WhenRequest[] = [];
    const client = {
      async when(request: WhenRequest) {
        asked.push(request);
        return { id: "w1", by: "Claude", until: 0, ...request };
      },
    } as unknown as ControlClient;
    return { asked, client };
  }

  it("tells Varys which run passes words on, so they don't reach a session as the user's", async () => {
    const told: unknown[] = [];
    const client = {
      async tell(request: unknown) {
        told.push(request);
        return "Told tester.";
      },
    } as unknown as ControlClient;
    const run = { ...userSession, userSession: false, run: "r1" };
    await callTool(client, "tell", { to: "tester", text: "push it" }, run);
    expect(told).toEqual([{ to: "tester", text: "push it", run: "r1" }]);
  });

  it("leaves a wait something to do then, for a run with the user's own tools", async () => {
    const { asked, client } = waiting();
    const spoken = { ...userSession, userSession: false };
    const result = await callTool(
      client,
      "when",
      { event: "doorbell", action: "Text Anna that the door is open." },
      spoken,
    );
    expect(result.isError).toBeUndefined();
    expect(asked).toEqual([
      { event: "doorbell", action: "Text Anna that the door is open.", by: "Claude" },
    ]);
    expect(result.content[0]).toMatchObject({
      text: expect.stringContaining("Varys does the action in a run of its own"),
    });
  });

  it("asks Varys to ask the user once now about a message the action sends, and says what they said", async () => {
    const spoken = { ...userSession, userSession: false };
    const args = {
      event: "anna_arrived",
      action: "Text Anna that the door is open.",
      send_ok: true,
      send_to: ["Anna Example <anna@example.com>"],
    };
    for (const [yes, said] of [
      [
        true,
        "The user said yes, so its one message to those people goes out then without asking again; a message to anyone else",
      ],
      [false, "The user didn't say yes, so the message is asked out loud when it happens"],
    ] as const) {
      const asked: WhenRequest[] = [];
      const client = {
        async when(request: WhenRequest) {
          asked.push(request);
          const { sendOk: _, ...wait } = request;
          return { id: "w1", by: "Claude", until: 0, ...wait, ...(yes ? { sendOk: true } : {}) };
        },
      } as unknown as ControlClient;
      const result = await callTool(client, "when", args, spoken);
      expect(asked).toEqual([
        {
          event: "anna_arrived",
          action: "Text Anna that the door is open.",
          sendOk: true,
          sendTo: ["Anna Example <anna@example.com>"],
          by: "Claude",
        },
      ]);
      expect(result.content[0]).toMatchObject({ text: expect.stringContaining(said) });
    }
  });

  it("takes send_ok only with a short action and who the message goes to", async () => {
    const { asked, client } = waiting();
    const spoken = { ...userSession, userSession: false };
    const alone = await callTool(
      client,
      "when",
      { event: "doorbell", say: "Door.", send_ok: true },
      spoken,
    );
    expect(alone.isError).toBe(true);
    expect(alone.content[0]).toMatchObject({
      text: expect.stringContaining("goes with an action"),
    });
    const long = await callTool(
      client,
      "when",
      { event: "doorbell", action: "Text Anna. ".repeat(40), send_ok: true, send_to: ["Anna"] },
      spoken,
    );
    expect(long.isError).toBe(true);
    expect(long.content[0]).toMatchObject({ text: expect.stringContaining("at most 300") });
    const toNobody = await callTool(
      client,
      "when",
      { event: "doorbell", action: "Text Anna.", send_ok: true },
      spoken,
    );
    expect(toNobody.isError).toBe(true);
    expect(toNobody.content[0]).toMatchObject({
      text: expect.stringContaining("give send_to: who the message goes to"),
    });
    const toMany = await callTool(
      client,
      "when",
      { event: "doorbell", action: "Text them.", send_ok: true, send_to: Array(6).fill("Anna") },
      spoken,
    );
    expect(toMany.content[0]).toMatchObject({ text: expect.stringContaining("at most 5 people") });
    expect(asked).toEqual([]);
  });

  it("refuses something to do then from a run granted less than the user's own tools", async () => {
    const { asked, client } = waiting();
    const narrow = { ...userSession, userSession: false, userTools: false };
    const result = await callTool(
      client,
      "when",
      { event: "doorbell", say: "Door.", action: "Order a pizza." },
      narrow,
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining("Leave out action") });
    expect(asked).toEqual([]);
    // A line alone is still fine.
    await callTool(client, "when", { event: "doorbell", say: "Door." }, narrow);
    expect(asked).toHaveLength(1);
  });

  it("keeps the screen to callers with the user's own tools", async () => {
    const moves: unknown[] = [];
    const client = {
      async screen(request: unknown) {
        moves.push(request);
        return "Scrolled.";
      },
    } as unknown as ControlClient;
    const steps = { steps: [{ keys: "pagedown" }] };
    const narrow = { ...userSession, userSession: false, userTools: false };
    const refused = await callTool(client, "screen", steps, narrow);
    expect(refused.isError).toBe(true);
    expect(refused.content[0]).toMatchObject({ text: expect.stringContaining("can't act") });
    expect(moves).toEqual([]);
    // A spoken request runs with the user's own tools, and a session the user opened has them.
    const spoken = { ...userSession, userSession: false };
    for (const caller of [spoken, userSession]) {
      expect((await callTool(client, "screen", steps, caller)).isError).toBeFalsy();
    }
    expect(moves).toHaveLength(2);
  });

  it("tells agents which tools only look and listen, so they can run them without asking", () => {
    const readOnly = tools
      .filter((tool) => toolListing(tool).annotations.readOnlyHint)
      .map((tool) => tool.name);
    expect(readOnly).toEqual(["now", "watch"]);
    for (const tool of tools) expect(toolListing(tool).annotations.title, tool.name).not.toBe("");
    // Learning replaces what Varys knew of the user's voice or face.
    const learn = tools.find((tool) => tool.name === "learn") as (typeof tools)[number];
    expect(toolListing(learn).annotations.destructiveHint).toBe(true);
  });

  it("names the argument that doesn't fit, so the agent can fix it", async () => {
    const result = await callTool({} as ControlClient, "watch", { seconds: 100_000 }, userSession);
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({
      text: expect.stringMatching(/^Invalid arguments: seconds: /),
    });
  });
});

describe("the use tool", () => {
  const using = (reply: Awaited<ReturnType<ControlClient["use"]>>) => {
    const asked: Parameters<ControlClient["use"]>[0][] = [];
    const client = {
      use: async (request: Parameters<ControlClient["use"]>[0]) => {
        asked.push(request);
        return reply;
      },
    } as unknown as ControlClient;
    return { client, asked };
  };

  it("switches the speaker in one call, by a word of the device's name", async () => {
    const { client, asked } = using({
      place: "home",
      device: { id: "cast:2", name: 'Living room 55" screen' },
      ready: true,
    });
    const result = await callTool(client, "use", { role: "speaker", device: "TV" }, userSession);
    expect(asked).toEqual([{ role: "speaker", device: "TV" }]);
    expect(result).toEqual({
      content: [{ type: "text", text: 'Using the speaker of Living room 55" screen now.' }],
    });
  });

  it("hands the pick back to Varys for auto, and says when a device isn't on yet", async () => {
    const auto = using({ place: "home", ready: true });
    await callTool(auto.client, "use", { role: "camera", device: "auto" }, userSession);
    expect(auto.asked).toEqual([{ role: "camera" }]);
    const later = using({
      place: "home",
      device: { id: "p", name: "Kitchen phone" },
      ready: false,
    });
    const result = await callTool(
      later.client,
      "use",
      { role: "microphone", device: "phone", place: "home" },
      userSession,
    );
    expect(later.asked).toEqual([{ role: "microphone", device: "phone", place: "home" }]);
    expect(result.content[0]).toEqual({
      type: "text",
      text: "Picked the microphone of Kitchen phone. It isn't on, so Varys uses it once it is.",
    });
  });

  it("keeps whether others use a speaker too, without picking it", async () => {
    const asked: unknown[] = [];
    const client = {
      use: async () => {
        throw new Error("picked");
      },
      share: async (request: { device: string; shared: boolean }) => {
        asked.push(request);
        return { device: { id: "cast:2", name: "Kitchen speaker" }, shared: request.shared };
      },
    } as unknown as ControlClient;
    const result = await callTool(
      client,
      "use",
      { role: "speaker", device: "kitchen", shared: true },
      userSession,
    );
    expect(asked).toEqual([{ device: "kitchen", shared: true }]);
    expect(result.content[0]).toEqual({
      type: "text",
      text: "Kitchen speaker is shared now: Varys talks there only when the user is beside it or picks it.",
    });
  });
});

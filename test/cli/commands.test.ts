import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandContext } from "../../src/cli/commands.js";
import { type ControlClient, ControlError } from "../../src/cli/control-client.js";
import { run } from "../../src/cli/run.js";
import { varysPaths } from "../../src/core/paths.js";

function fakeClient(options: { failWith?: Error } = {}) {
  const calls: unknown[][] = [];
  const check = () => {
    if (options.failWith) {
      throw options.failWith;
    }
  };
  const client: ControlClient = {
    async say(request) {
      calls.push(["say", request]);
      check();
    },
    async look(request) {
      calls.push(["look", request]);
      check();
      return new Uint8Array([1, 2, 3]);
    },
    async ask(request) {
      calls.push(["ask", request]);
      check();
      return "tomorrow";
    },
    async notify(request) {
      calls.push(["notify", request]);
      check();
    },
    async reset() {
      calls.push(["reset"]);
      check();
    },
    async inbox() {
      return [];
    },
    async tell() {
      return undefined;
    },
  };
  return { client, calls };
}

describe("varys commands", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "varys-cli-"));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  async function exec(
    args: string[],
    options: { client?: ControlClient; env?: NodeJS.ProcessEnv; stdin?: string } = {},
  ) {
    const out: string[] = [];
    const err: string[] = [];
    const output = { out: (line: string) => out.push(line), err: (line: string) => err.push(line) };
    const context: CommandContext = {
      output,
      paths: varysPaths({ VARYS_HOME: home }),
      client: options.client ?? fakeClient().client,
      env: options.env ?? {},
      readStdin: async () => options.stdin ?? "",
      now: () => new Date(2026, 9, 18, 8, 30),
    };
    const code = await run(args, output, context);
    return { code, out: out.join("\n"), err: err.join("\n") };
  }

  it("says text", async () => {
    const { client, calls } = fakeClient();
    const result = await exec(["say", "--device", "kitchen", "Dinner", "is", "ready."], { client });
    expect(result.code).toBe(0);
    expect(calls).toEqual([["say", { text: "Dinner is ready.", deviceId: "kitchen" }]]);
  });

  it("starts fresh", async () => {
    const { client, calls } = fakeClient();
    const result = await exec(["reset"], { client });
    expect(result.code).toBe(0);
    expect(result.out).toContain("Started fresh");
    expect(calls).toEqual([["reset"]]);
  });

  it("needs text to say", async () => {
    expect((await exec(["say"])).code).toBe(2);
  });

  it("reports when Varys isn't running", async () => {
    const { client } = fakeClient({ failWith: new ControlError("Varys isn't running.") });
    const result = await exec(["say", "hello"], { client });
    expect(result).toMatchObject({ code: 1, err: "Varys isn't running." });
  });

  it("saves a frame and prints its path", async () => {
    const result = await exec(["look"]);
    const path = join(
      home,
      "agent",
      "frames",
      `look-${new Date(2026, 9, 18, 8, 30).getTime()}.jpg`,
    );
    expect(result).toMatchObject({ code: 0, out: path });
    expect(new Uint8Array(await readFile(path))).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("asks and prints the answer", async () => {
    const { client, calls } = fakeClient();
    const result = await exec(["ask", "--timeout", "20s", "When", "is", "the", "dentist?"], {
      client,
    });
    expect(result).toMatchObject({ code: 0, out: "tomorrow" });
    expect(calls).toEqual([["ask", { question: "When is the dentist?", timeoutMs: 20_000 }]]);
  });

  it("rejects unknown options", async () => {
    const result = await exec(["say", "--loud", "hi"]);
    expect(result.code).toBe(2);
  });

  describe("notify", () => {
    const stop = JSON.stringify({ hook_event_name: "Stop", last_assistant_message: "All done." });

    it("forwards a hook payload from stdin and prints {}", async () => {
      const { client, calls } = fakeClient();
      const result = await exec(["notify", "--source", "claude-code"], { client, stdin: stop });
      expect(result).toMatchObject({ code: 0, out: "{}" });
      expect(calls).toEqual([
        ["notify", { source: "claude-code", message: "Claude Code finished: All done." }],
      ]);
    });

    it("accepts the payload as an argument", async () => {
      const { client, calls } = fakeClient();
      const payload = JSON.stringify({ type: "agent-turn-complete" });
      await exec(["notify", "--source", "codex", payload], { client });
      expect(calls).toEqual([["notify", { source: "codex", message: "Codex finished." }]]);
    });

    it("stays silent inside runs Varys started", async () => {
      const { client, calls } = fakeClient();
      const result = await exec(["notify", "--source", "codex"], {
        client,
        stdin: stop,
        env: { VARYS_RUN: "run-1" },
      });
      expect(result).toMatchObject({ code: 0, out: "{}" });
      expect(calls).toEqual([]);
    });

    it.each([
      [
        "Varys isn't running",
        { client: fakeClient({ failWith: new ControlError("down") }).client, stdin: stop },
      ],
      ["the payload is garbage", { stdin: "{not json" }],
      ["there is no payload", {}],
    ])("never fails the hook when %s", async (_label, options) => {
      const result = await exec(["notify", "--source", "codex"], options);
      expect(result).toEqual({ code: 0, out: "{}", err: "" });
    });
  });

  describe("check", () => {
    it("reports valid routines", async () => {
      await writeFile(join(home, "walk-in.md"), "---\non: person_entered\n---\nGreet me.\n");
      const result = await exec(["check", home]);
      expect(result).toMatchObject({ code: 0, out: "1 routine OK." });
    });

    it("lists problems per file and fails", async () => {
      await writeFile(join(home, "walk-in.md"), "---\non: person_entered\n---\nGreet me.\n");
      await writeFile(join(home, "broken.md"), "---\non: schedule\n---\nCheck mail.\n");
      const result = await exec(["check", home]);
      expect(result.code).toBe(1);
      expect(result.err).toContain("broken.md:");
      expect(result.err).toContain('exactly one of "every" or "at"');
      expect(result.err).toContain("1 routine OK, 1 with problems.");
    });

    it("checks the routines folder by default", async () => {
      expect(await exec(["check"])).toMatchObject({ code: 0, out: "0 routines OK." });
    });
  });
});

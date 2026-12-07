import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandContext } from "../../src/cli/command.js";
import { command } from "../../src/cli/commands/adapters.js";
import type { ControlClient } from "../../src/control/control-client.js";
import { varysPaths } from "../../src/core/paths.js";

/** An adapter that says hello, what it has, a picture and an event, and stops when told. */
const program = `
import { createInterface } from "node:readline";
const write = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
write({ type: "hello", protocol: 1 });
createInterface({ input: process.stdin }).on("line", (line) => {
  if (JSON.parse(line).type !== "welcome") return;
  write({ type: "status", camera: true, microphone: false, speaker: false, events: ["doorbell_pressed"] });
  const jpeg = Buffer.from([1, 0xff, 0xd8, 0xff, 0xd9]);
  process.stdout.write(JSON.stringify({ type: "binary", bytes: jpeg.length }) + "\\n");
  process.stdout.write(jpeg);
  write({ type: "event", name: "doorbell_pressed" });
});
`;

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "varys-adapters-"));
  const folder = join(home, "adapters", "doorbell");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "main.mjs"), program);
  await writeFile(
    join(folder, "adapter.json"),
    JSON.stringify({
      name: "doorbell",
      version: "0.2.0",
      about: "A test doorbell.",
      protocol: 1,
      run: ["node", "main.mjs"],
      settings: {
        token: { about: "Its key.", secret: true, required: true },
        room: { about: "Where it is.", default: "hall" },
      },
    }),
  );
  await mkdir(join(home, "adapters", "broken"));
  await writeFile(join(home, "adapters", "broken", "adapter.json"), "{");
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

async function adapters(args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const context: CommandContext = {
    output: { out: (line) => out.push(line), err: (line) => err.push(line) },
    paths: varysPaths({ VARYS_HOME: home }),
    client: {} as ControlClient,
    env: {},
    readStdin: async () => "",
  };
  const code = await command.run(args, context);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("varys adapters", () => {
  it("lists the user's adapters and those Varys ships, with their settings", async () => {
    const result = await adapters([]);
    expect(result.out).toContain("doorbell 0.2.0 (yours): A test doorbell.");
    expect(result.out).toContain("  --token (secret, required): Its key.");
    expect(result.out).toContain("  --room: Where it is. Unset: hall.");
    expect(result.out).toMatch(/webhook \S+ \(comes with Varys, brings events\)/);
    expect(result.err).toContain("Can't read an adapter:");
    expect(result.code).toBe(1);
  });

  it("checks one, and says what to do next without its secret", async () => {
    const result = await adapters(["check", "doorbell", "--seconds", "0.5", "--token", "s3cret"]);
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(result.out).toContain("✓ Sent 1 event: doorbell_pressed (1).");
    const picture = join(home, "adapter-check.jpg");
    expect(result.out).toContain(`Show the user ${picture} and ask if that's the right view.`);
    expect(result.out).toContain("Ask the user whether doorbell_pressed came when they did it.");
    expect(result.out).toContain(
      'Add it: varys devices add adapter "<a name>" --adapter doorbell --token <…>',
    );
    expect(result.out).not.toContain("s3cret");
  });

  it("exits 1 when the check fails, and 2 when called wrongly", async () => {
    const failed = await adapters(["check", "doorbell", "--seconds", "0.5"]);
    expect(failed.code).toBe(1);
    expect(failed.out).toContain("✗ It can't start: it needs --token.");
    expect((await adapters(["check", "nothing-here"])).code).toBe(1);
    expect((await adapters(["check"])).code).toBe(2);
    expect((await adapters(["check", "doorbell", "--seconds", "soon"])).code).toBe(2);
    expect((await adapters(["fix"])).code).toBe(2);
  });
});

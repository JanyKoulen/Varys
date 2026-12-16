import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkAdapter } from "../../src/sensors/adapter-check.js";
import { findAdapter, readAdapter, shippedAdaptersFolder } from "../../src/sensors/adapters.js";

/** A small adapter that behaves as its first argument says. */
const program = `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync("pid", String(process.pid));
const write = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const mode = process.argv[2] ?? "good";
if (mode === "silent") setInterval(() => {}, 1000);
else write({ type: "hello", protocol: { stringy: "2", newer: 2 }[mode] ?? 1 });
if (mode === "stubborn") setInterval(() => {}, 1000);
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type !== "welcome") return;
  if (mode === "leaky") console.error("my key is " + message.settings.token);
  else console.error("watching for " + message.name);
  write({ type: "status", camera: false, microphone: false, speaker: false, events: ["doorbell_pressed"] });
  if (mode === "caller") write({ type: "call-offer", callId: 1, sdp: "v=0" });
  if (mode === "talker") {
    write({ type: "audio", sampleRate: 16000, speaker: false });
    const sound = Buffer.alloc(1 + 16000);
    sound[0] = 2;
    process.stdout.write(JSON.stringify({ type: "binary", bytes: sound.length }) + "\\n");
    process.stdout.write(sound);
  }
  if (mode === "flood") for (let i = 0; i < 25; i++) process.stdout.write("not json\\n");
  if (mode === "junk") {
    process.stdout.write("not json\\n");
    write({ type: "event", name: "Not A Name" });
  }
  const jpeg = Buffer.from([1, 0xff, 0xd8, 0xff, 0xd9]);
  process.stdout.write(JSON.stringify({ type: "binary", bytes: jpeg.length }) + "\\n");
  process.stdout.write(jpeg);
  write({ type: "battery", level: 80 });
  write({ type: "event", name: "doorbell_pressed" });
  write({ type: "event", name: "motion" });
});
`;

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "varys-adapter-check-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function fake(mode: string) {
  const folder = join(dir, "doorbell");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "main.mjs"), program);
  await writeFile(
    join(folder, "adapter.json"),
    JSON.stringify({
      name: "doorbell",
      version: "0.1.0",
      about: "A test doorbell.",
      protocol: 1,
      run: ["node", "main.mjs", mode],
      settings: { token: { about: "Its key.", secret: true, required: true } },
    }),
  );
  return readAdapter(folder);
}

const texts = (lines: { level: string; text: string }[], level: string) =>
  lines.filter((line) => line.level === level).map((line) => line.text);

describe("checking an adapter", () => {
  it("says what a good one sent, and saves its last picture", async () => {
    const picturePath = join(dir, "last.jpg");
    const report = await checkAdapter(await fake("good"), {
      settings: { token: "s3cret-key" },
      seconds: 0.2,
      picturePath,
    });
    expect(texts(report.lines, "fail")).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.events).toEqual(["doorbell_pressed", "motion"]);
    expect(report.picture).toBe(picturePath);
    expect([...(await readFile(picturePath))]).toEqual([0xff, 0xd8, 0xff, 0xd9]);
    if (process.platform !== "win32") expect((await stat(picturePath)).mode & 0o777).toBe(0o600);
    const ok = texts(report.lines, "ok");
    expect(ok[0]).toMatch(/^Said hello in \d+\.\d s, speaking protocol 1\.$/);
    expect(ok).toContain(
      "Says it has no camera, microphone or speaker, and events doorbell_pressed.",
    );
    expect(ok).toContain("Sent 2 events: doorbell_pressed (1), motion (1).");
    expect(ok).toContain("Sent kinds Varys doesn't know, which it skips: battery.");
    expect(ok).toContain("Stopped when its input closed.");
    expect(ok).toContain("It said: watching for Check");
    expect(texts(report.lines, "warn")).toEqual([
      "Its status doesn't list motion in events, so agents won't expect it.",
    ]);
  });

  it("fails one that never says hello", async () => {
    const report = await checkAdapter(await fake("silent"), {
      settings: { token: "s3cret-key" },
      seconds: 0.2,
      helloMs: 100,
    });
    expect(report.ok).toBe(false);
    expect(texts(report.lines, "fail")).toEqual(["It didn't say hello within 0.1 seconds."]);
    // Stopped and gone by the time it reports, not left running in its folder. A slow computer
    // may stop it before it has written its process id, and then it never writes one.
    const pidFile = join(dir, "doorbell", "pid");
    const written = await readFile(pidFile, "utf8").catch(() => undefined);
    if (written === undefined) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      await expect(readFile(pidFile, "utf8")).rejects.toThrow();
    } else {
      expect(() => process.kill(Number(written), 0)).toThrow();
    }
  });

  it("fails one that prints its secret, and hides it in what it reports", async () => {
    const report = await checkAdapter(await fake("leaky"), {
      settings: { token: "s3cret-key" },
      seconds: 0.2,
    });
    expect(report.ok).toBe(false);
    expect(texts(report.lines, "fail")).toEqual([
      "It printed a secret setting's value on its error output.",
    ]);
    expect(texts(report.lines, "ok")).toContain("It said: my key is ***");
    expect(JSON.stringify(report)).not.toContain("s3cret-key");
  });

  it("says how many messages Varys can't read, and the first", async () => {
    const report = await checkAdapter(await fake("junk"), {
      settings: { token: "s3cret-key" },
      seconds: 0.2,
    });
    expect(report.ok).toBe(true);
    expect(texts(report.lines, "warn")).toContain(
      "Wrote 2 messages Varys can't read; the first: wrote a line that isn't JSON.",
    );
  });

  it("reads what it sends as a running Varys does, so a call offer is not taken", async () => {
    const report = await checkAdapter(await fake("caller"), {
      settings: { token: "s3cret-key" },
      seconds: 0.2,
    });
    expect(texts(report.lines, "warn")).toContain(
      "Wrote 1 message Varys can't read; the first: sent a call-offer message, which Varys doesn't take from an adapter.",
    );
  });

  it("says how much sound it sent once it said how it sends it", async () => {
    const report = await checkAdapter(await fake("talker"), {
      settings: { token: "s3cret-key" },
      seconds: 0.2,
    });
    expect(report.ok).toBe(true);
    expect(texts(report.lines, "ok")).toContain("Sent 0.5 s of microphone sound.");
  });

  it("fails one whose hello Varys can't read, or that speaks a newer protocol", async () => {
    const stringy = await checkAdapter(await fake("stringy"), {
      settings: { token: "s3cret-key" },
      seconds: 0.2,
      helloMs: 300,
    });
    expect(texts(stringy.lines, "fail")).toEqual(["It didn't say hello within 0.3 seconds."]);
    expect(texts(stringy.lines, "warn")[0]).toMatch(
      /^Wrote 1 message Varys can't read; the first: said hello wrong \(protocol: /,
    );
    const newer = await checkAdapter(await fake("newer"), {
      settings: { token: "s3cret-key" },
      seconds: 0.2,
    });
    expect(texts(newer.lines, "fail")).toEqual(["It speaks device protocol 2; update Varys."]);
  });

  it("fails one that keeps writing what Varys can't read, as Varys would start it over", async () => {
    const report = await checkAdapter(await fake("flood"), {
      settings: { token: "s3cret-key" },
      seconds: 2,
    });
    expect(texts(report.lines, "fail")).toEqual([
      "Varys would start it over: it kept writing messages Varys can't read.",
    ]);
  });

  it("warns about one that keeps running once its input closes", async () => {
    const report = await checkAdapter(await fake("stubborn"), {
      settings: { token: "s3cret-key" },
      seconds: 0.2,
      stopMs: 100,
    });
    expect(report.ok).toBe(true);
    expect(texts(report.lines, "warn")).toContain(
      "It kept running after its input closed; it should stop then.",
    );
  });

  it("doesn't start one without its required settings", async () => {
    const report = await checkAdapter(await fake("good"), { settings: {}, seconds: 0.2 });
    expect(report).toEqual({
      ok: false,
      lines: [{ level: "fail", text: "It can't start: it needs --token." }],
      events: [],
    });
  });

  it("passes the webhook adapter Varys ships", async () => {
    const adapter = await findAdapter("webhook", [shippedAdaptersFolder()]);
    const report = await checkAdapter(adapter, {
      settings: { token: "a-long-test-token", port: 0 },
      seconds: 0.2,
    });
    expect(texts(report.lines, "fail")).toEqual([]);
    expect(report.ok).toBe(true);
    expect(texts(report.lines, "ok")).toContain("Stopped when its input closed.");
  });
});

import { describe, expect, it } from "vitest";
import { consumeLines, runCommand } from "../../src/agents/process.js";

const node = process.execPath;
const base = { cwd: process.cwd(), env: process.env, timeoutMs: 10_000, killGraceMs: 200 };

function script(source: string): string[] {
  return ["-e", source];
}

describe("runCommand", () => {
  it("passes input on stdin and collects output and the exit code", async () => {
    const result = await runCommand(
      node,
      script(
        "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{process.stdout.write(s.toUpperCase());process.stderr.write('note');process.exitCode=3})",
      ),
      { ...base, input: "hello" },
    );
    expect(result).toMatchObject({
      exitCode: 3,
      stdout: "HELLO",
      stderr: "note",
      timedOut: false,
      aborted: false,
    });
  });

  it("reports spawn and stdout as they arrive", async () => {
    const chunks: string[] = [];
    let spawned = false;
    const result = await runCommand(
      node,
      script("process.stdout.write('one\\n');process.stdout.write('two\\n')"),
      {
        ...base,
        onSpawn: () => {
          spawned = true;
        },
        onStdout: (chunk) => chunks.push(chunk.toString("utf8")),
      },
    );
    expect(spawned).toBe(true);
    expect(chunks.join("")).toBe(result.stdout);
    expect(result.stdout).toBe("one\ntwo\n");
  });

  it("splits chunks into lines", () => {
    const lines: string[] = [];
    let rest = consumeLines("", "hel", (line) => lines.push(line));
    rest = consumeLines(rest, "lo\nwor", (line) => lines.push(line));
    rest = consumeLines(rest, "ld\n", (line) => lines.push(line));
    expect(lines).toEqual(["hello", "world"]);
    expect(rest).toBe("");
  });

  it("closes stdin when there is no input", async () => {
    const result = await runCommand(
      node,
      script("process.stdin.on('data',()=>{}).on('end',()=>console.log('eof'))"),
      base,
    );
    expect(result.stdout.trim()).toBe("eof");
  });

  it("interrupts a run that exceeds its timeout", async () => {
    const started = Date.now();
    const result = await runCommand(
      node,
      script("process.on('SIGINT',()=>process.exit(130));setInterval(()=>{},1000)"),
      { ...base, timeoutMs: 200 },
    );
    expect(result.timedOut).toBe(true);
    expect(result.exitCode === 130 || result.exitCode === 1 || result.signal !== null).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it.skipIf(process.platform === "win32")(
    "escalates to SIGTERM and SIGKILL when the process ignores SIGINT",
    async () => {
      const result = await runCommand(
        node,
        script("process.on('SIGINT',()=>{});process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"),
        { ...base, timeoutMs: 100, killGraceMs: 100 },
      );
      expect(result.timedOut).toBe(true);
      expect(result.signal).toBe("SIGKILL");
    },
  );

  it("stops when the abort signal fires", async () => {
    const controller = new AbortController();
    const pending = runCommand(node, script("setInterval(()=>{},1000)"), {
      ...base,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 100);
    const result = await pending;
    expect(result.aborted).toBe(true);
    expect(result.timedOut).toBe(false);
  });

  it("doesn't start when the signal is already aborted", async () => {
    const result = await runCommand(node, script("console.log('ran')"), {
      ...base,
      signal: AbortSignal.abort(),
    });
    expect(result).toMatchObject({ aborted: true, stdout: "" });
  });

  it("reports a missing command", async () => {
    const result = await runCommand("varys-command-that-does-not-exist", [], base);
    expect(result.spawnError?.code).toBe("ENOENT");
  });

  it("caps collected output", async () => {
    const result = await runCommand(node, script("process.stdout.write('x'.repeat(10000))"), {
      ...base,
      maxOutputBytes: 100,
    });
    expect(result.stdout).toHaveLength(100);
  });
});

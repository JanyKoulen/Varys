import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ProgramError, runProgram, runProgramBytes } from "../../src/core/run.js";
import { errorCode } from "../../src/core/unknown.js";

// Node itself is the program: it is there wherever the tests run.
const node = process.execPath;
const script = (code: string) => ["-e", code];

describe("runProgram", () => {
  it("resolves with what the program printed", async () => {
    expect(await runProgram(node, script("process.stdout.write('héllo\\n')"))).toBe("héllo\n");
  });

  it("says why it failed in the first line the program wrote to stderr", async () => {
    const failed = await runProgram(
      node,
      script(
        "console.error('\\n  no such window  \\nmore detail'); process.stdout.write('half'); process.exit(3)",
      ),
    ).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(ProgramError);
    expect(failed).toMatchObject({
      message: "no such window",
      exitCode: 3,
      code: undefined,
      stdout: "half",
    });
    expect((failed as ProgramError).stderr).toContain("more detail");
  });

  it("names the exit code when the program said nothing", async () => {
    await expect(runProgram(node, script("process.exit(2)"))).rejects.toThrow(
      `${node} exited with code 2`,
    );
  });

  it("keeps Node's code for a program that isn't installed", async () => {
    const missing = await runProgram("varys-no-such-program", []).catch((error: unknown) => error);
    expect(errorCode(missing)).toBe("ENOENT");
    expect(missing).toBeInstanceOf(ProgramError);
  });

  it("stops a program that takes too long", async () => {
    await expect(
      runProgram(node, script("setTimeout(() => {}, 10_000)"), { timeout: 100 }),
    ).rejects.toThrow("took too long");
  });

  it("rejects with Node's own AbortError when stopped", async () => {
    const controller = new AbortController();
    const running = runProgram(node, script("setTimeout(() => {}, 10_000)"), {
      signal: controller.signal,
    });
    controller.abort();
    await expect(running).rejects.toMatchObject({ name: "AbortError" });
  });

  it("rejects only once a program it stopped has exited", async () => {
    const folder = await mkdtemp(join(tmpdir(), "varys-run-"));
    const pidFile = join(folder, "pid");
    try {
      const controller = new AbortController();
      const running = runProgram(
        node,
        script(
          `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 10_000)`,
        ),
        { signal: controller.signal },
      );
      const pid = await vi.waitFor(async () => Number(await readFile(pidFile, "utf8")));
      controller.abort();
      await expect(running).rejects.toMatchObject({ name: "AbortError" });
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it("fails rather than keep more output than it may", async () => {
    const failed = await runProgram(node, script("process.stdout.write('x'.repeat(4096))"), {
      maxBuffer: 1024,
    }).catch((error: unknown) => error);
    expect(errorCode(failed)).toBe("ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
  });
});

describe("runProgramBytes", () => {
  it("resolves with the bytes the program printed", async () => {
    const bytes = await runProgramBytes(
      node,
      script("process.stdout.write(Buffer.from([0xff, 0xd8, 0x00, 0xff]))"),
    );
    expect([...bytes]).toEqual([0xff, 0xd8, 0x00, 0xff]);
  });

  it("says why it failed in words", async () => {
    await expect(
      runProgramBytes(node, script("console.error('bad picture'); process.exit(1)")),
    ).rejects.toThrow("bad picture");
  });
});

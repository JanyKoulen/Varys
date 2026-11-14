import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { consumeLines, runCommand, runsProgram } from "../../src/agents/process.js";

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
      // The shell ignores both signals before anything else, and `sleep` inherits that. A Node
      // child would only ignore them once it had started, which can take longer than the timeout.
      const result = await runCommand("sh", ["-c", "trap '' INT TERM; sleep 30"], {
        ...base,
        timeoutMs: 100,
        killGraceMs: 100,
      });
      expect(result.timedOut).toBe(true);
      expect(result.signal).toBe("SIGKILL");
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps the answer of a run that exited while a child it started holds the output open",
    async () => {
      const started = Date.now();
      const result = await runCommand("sh", ["-c", "sleep 3 & echo 'The answer.'"], {
        ...base,
        timeoutMs: 2000,
      });
      expect(result).toMatchObject({ exitCode: 0, stdout: "The answer.\n", timedOut: false });
      expect(Date.now() - started).toBeLessThan(1500);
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

  it("caps collected output, keeping some of its start and the rest from its end", async () => {
    const result = await runCommand(
      node,
      script("process.stdout.write('a'.repeat(5000)+'z'.repeat(5000))"),
      { ...base, maxOutputBytes: 100 },
    );
    expect(result.stdout).toBe(
      `${"a".repeat(25)}\n[… 9900 bytes of output left out …]\n${"z".repeat(75)}`,
    );
  });

  it("keeps the answer at the end of a long run's output", async () => {
    const result = await runCommand(
      node,
      script(
        "const line='noise '.repeat(170)+'\\n';for(let i=0;i<5*1024;i++)process.stdout.write(line);process.stdout.write('\\nThe real answer.\\n')",
      ),
      base,
    );
    expect(result.stdout.startsWith("noise noise")).toBe(true);
    expect(result.stdout).toMatch(/\n\[… \d+ bytes of output left out …\]\nnoise/);
    expect(result.stdout.endsWith("\n\nThe real answer.\n")).toBe(true);
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(4 * 1024 * 1024 + 100);
  });

  it("cuts output at whole lines, so the final JSON line still parses", async () => {
    const result = await runCommand(
      node,
      script(
        "for(let i=0;i<100;i++)console.log(JSON.stringify({type:'event',i}));console.log(JSON.stringify({type:'result',result:'done'}))",
      ),
      { ...base, maxOutputBytes: 400 },
    );
    const lines = result.stdout.trimEnd().split("\n");
    const marker = lines.find((line) => !line.startsWith("{"));
    expect(marker).toMatch(/^\[… \d+ bytes of output left out …\]$/);
    const events = lines.filter((line) => line !== marker).map((line) => JSON.parse(line));
    expect(events[0]).toEqual({ type: "event", i: 0 });
    expect(events.at(-1)).toEqual({ type: "result", result: "done" });
  });
});

describe("runsProgram", () => {
  const claude = (command: string) => runsProgram(command, "claude", "@anthropic-ai/claude-code");

  it("knows the program, its build, its npm script and its package's script", () => {
    expect(claude("claude")).toBe(true);
    expect(claude("/Users/sam/.local/bin/claude --resume abc")).toBe(true);
    expect(claude("claude.exe -p")).toBe(true);
    expect(claude("node /Users/sam/.nvm/versions/node/v22.11.0/bin/claude --continue")).toBe(true);
    expect(claude("node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js")).toBe(true);
    expect(runsProgram("/opt/homebrew/lib/codex-aarch64-apple-darwin", "codex")).toBe(true);
  });

  it("doesn't take another program for it because a word names it", () => {
    expect(claude("node /Users/sam/tools/claude-helper.js")).toBe(false);
    expect(claude("vim CLAUDE.md")).toBe(false);
    expect(claude("/usr/bin/vim /Users/sam/notes/claude")).toBe(false);
    expect(claude("/usr/bin/vim notes/claude")).toBe(false);
    expect(claude("/bin/zsh -c claude")).toBe(false);
  });

  it("knows it in a folder with a space in its path, by the files that are there", async () => {
    const home = await mkdtemp(join(tmpdir(), "varys runs program "));
    try {
      const bin = join(home, "Ann Lee", "bin");
      await mkdir(bin, { recursive: true });
      for (const file of ["node", "claude", "helper.js"]) await writeFile(join(bin, file), "");
      expect(claude(`${join(bin, "claude")} --resume abc`)).toBe(true);
      expect(claude(`${join(bin, "node")} ${join(bin, "claude")}`)).toBe(true);
      expect(claude(join(bin, "claude"))).toBe(true);
      // A folder named for the program, holding something else, isn't it.
      const named = join(home, "claude dev");
      await mkdir(named);
      await writeFile(join(named, "node"), "");
      expect(claude(`${join(named, "node")} ${join(bin, "helper.js")}`)).toBe(false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  consumeLines,
  endProgram,
  programToStart,
  runCommand,
  runsProgram,
  spawnProgram,
} from "../../src/agents/process.js";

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

  it("reads a line of many megabytes, such as an image, without searching it again for each chunk", () => {
    const chunk = "a".repeat(16 * 1024);
    const lines: string[] = [];
    const started = Date.now();
    let rest = "";
    for (let index = 0; index < 1280; index += 1) {
      rest = consumeLines(rest, chunk, (line) => lines.push(line));
    }
    rest = consumeLines(rest, "\nnext", (line) => lines.push(line));
    expect(lines.map((line) => line.length)).toEqual([1280 * chunk.length]);
    expect(rest).toBe("next");
    expect(Date.now() - started).toBeLessThan(1000);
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

  it("reports a program that can't start in its folder, which Node throws, as one that can't start", async () => {
    const dir = await mkdtemp(join(tmpdir(), "varys-process-"));
    try {
      const file = join(dir, "not-a-folder");
      await writeFile(file, "");
      // Windows names a working folder that is a file as missing.
      const code = process.platform === "win32" ? "ENOENT" : "ENOTDIR";
      const result = await runCommand(node, script("console.log('ran')"), { ...base, cwd: file });
      expect(result.spawnError?.code).toBe(code);
      // A session starts its program the same way, and hears of it as an event.
      const child = spawnProgram({ command: node, args: [] }, { cwd: file, env: process.env });
      const failed = await new Promise((resolve) => child.on("error", resolve));
      expect(failed).toMatchObject({ code });
      await endProgram(child, 200);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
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

describe("programToStart", () => {
  // The scripts npm (cmd-shim) and pnpm write for a package's command on Windows.
  const npmShim = (target: string) =>
    [
      "@ECHO off",
      "GOTO start",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      ":start",
      "SETLOCAL",
      "CALL :find_dp0",
      "",
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ") ELSE (",
      '  SET "_prog=node"',
      "  SET PATHEXT=%PATHEXT:;.JS;=;%",
      ")",
      "",
      `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${target}" %*`,
      "",
    ].join("\r\n");
  const pnpmShim = (target: string) =>
    [
      "@SETLOCAL",
      '@IF EXIST "%~dp0\\node.exe" (',
      `  "%~dp0\\node.exe"  "%~dp0\\${target}" %*`,
      ") ELSE (",
      "  @SET PATHEXT=%PATHEXT:;.JS;=;%",
      `  node  "%~dp0\\${target}" %*`,
      ")",
      "",
    ].join("\r\n");
  const programShim = (target: string) =>
    ["@ECHO off", "SET dp0=%~dp0", `"%dp0%\\${target}"   %*`, ""].join("\r\n");

  let home: string;
  let npm: string;
  const codexScript = () => join(npm, "node_modules", "@openai", "codex", "bin", "codex.js");

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "varys-program-"));
    npm = join(home, "npm");
    await mkdir(join(npm, "node_modules", "@openai", "codex", "bin"), { recursive: true });
    await writeFile(codexScript(), "process.stdout.write(process.argv.slice(2).join(' '))");
    await writeFile(join(npm, "codex.cmd"), npmShim("node_modules\\@openai\\codex\\bin\\codex.js"));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("runs an npm-installed CLI on Windows, which spawn can't start from its .cmd", async () => {
    const env = { Path: join(home, "empty") + delimiter + npm };
    const program = programToStart("codex", ["exec", "--json"], env, "win32");
    expect(program).toEqual({ command: process.execPath, args: [codexScript(), "exec", "--json"] });
  });

  it("runs the agent's command through its npm script on Windows", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      const env = { ...process.env, PATH: npm };
      const result = await runCommand("codex", ["exec", "--json"], { ...base, env });
      expect(result).toMatchObject({ exitCode: 0, stdout: "exec --json" });
    } finally {
      if (platform !== undefined) Object.defineProperty(process, "platform", platform);
    }
  });

  it("reads pnpm's script, and a script named by its path", async () => {
    const pnpm = join(home, "pnpm");
    await mkdir(pnpm);
    await writeFile(
      join(pnpm, "codex.cmd"),
      pnpmShim("..\\npm\\node_modules\\@openai\\codex\\bin\\codex.js"),
    );
    expect(programToStart("codex", ["exec"], { PATH: pnpm }, "win32")).toEqual({
      command: process.execPath,
      args: [codexScript(), "exec"],
    });
    expect(programToStart(join(npm, "codex.cmd"), [], {}, "win32").args).toEqual([codexScript()]);
  });

  it("starts the program a script runs, such as a package's own .exe", async () => {
    await mkdir(join(npm, "node_modules", "claude", "bin"), { recursive: true });
    await writeFile(join(npm, "node_modules", "claude", "bin", "claude.exe"), "");
    await writeFile(join(npm, "claude.cmd"), programShim("node_modules\\claude\\bin\\claude.exe"));
    expect(programToStart("claude", ["-p"], { PATH: npm }, "win32")).toEqual({
      command: join(npm, "node_modules", "claude", "bin", "claude.exe"),
      args: ["-p"],
    });
  });

  it("leaves a program alone where Windows starts it itself, and everywhere else", async () => {
    const native = join(home, "native");
    await mkdir(native);
    await writeFile(join(native, "codex.exe"), "");
    const asIs = { command: "codex", args: ["exec"] };
    const both = { PATH: native + delimiter + npm };
    expect(programToStart("codex", ["exec"], both, "win32")).toEqual(asIs);
    expect(programToStart("codex", ["exec"], { PATH: npm }, "linux")).toEqual(asIs);
    expect(programToStart("aider", [], { PATH: npm }, "win32")).toEqual({
      command: "aider",
      args: [],
    });
  });
});

describe("endProgram", () => {
  const start = (script: string) =>
    spawnProgram({ command: process.execPath, args: ["-e", script] }, { env: process.env });

  it("closes the program's input and waits for it to exit", async () => {
    const child = start("process.stdin.resume(); process.stdin.on('end', () => process.exit(0))");
    await endProgram(child, 5000);
    expect(child.exitCode).toBe(0);
  });

  it("stops a program that keeps running after its input closes", async () => {
    const child = start(
      "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); console.log('ready')",
    );
    // Only once it ignores SIGTERM, so that it takes the SIGKILL to stop it.
    await new Promise((resolve) => child.stdout?.once("data", resolve));
    await endProgram(child, 100);
    expect(child.signalCode).toBe(process.platform === "win32" ? null : "SIGKILL");
  });
});

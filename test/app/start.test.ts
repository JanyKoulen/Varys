import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { start } from "../../src/app/start.js";
import { stopRunningVarys } from "../../src/cli/stop-varys.js";
import { createControlClient, NotRunningError } from "../../src/control/control-client.js";
import { controlFilePath } from "../../src/control/control-protocol.js";
import { varysPaths } from "../../src/core/paths.js";
import type { ModelInstaller } from "../../src/setup/models.js";
import type { CheckoutVersion } from "../../src/setup/version.js";

// No voice built into the computer, such as macOS's `say`: with one, speech is never off.
vi.mock("../../src/voice/text-to-speech/system.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/voice/text-to-speech/system.js")>()),
  findSystemVoice: async () => undefined,
}));

/**
 * `varys start` as a whole, on a computer where nothing is set up: no models, no keys. It must
 * come up, say what is off, answer its tools, and stop cleanly. Nothing here reaches the network:
 * sounds are off so their model isn't fetched, and the other models are only reported missing.
 */
/** A model that isn't installed and can't be downloaded, as on a computer without internet. */
const offline = async (): Promise<ModelInstaller[]> => [
  {
    label: "wake word (test-kws)",
    background: false,
    bytes: 3_000_000,
    installed: async () => false,
    install: async () => {
      throw new Error("no internet connection");
    },
  },
];

describe("varys start", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  let lines: string[];
  let stop: () => void;
  let running: Promise<number> | undefined;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "varys-start-"));
    // Varys reads the user's Claude Code history from their home folder; this one has none.
    vi.stubEnv("HOME", home);
    // Nor any program, whatever the computer that runs the tests has: no agent, git or sound tool.
    const programs = join(home, "bin");
    await mkdir(programs);
    vi.stubEnv("PATH", programs);
    env = { VARYS_HOME: join(home, ".varys"), HOME: home, PATH: programs };
    await mkdir(join(home, ".varys"), { recursive: true });
    await writeFile(
      join(home, ".varys", "config.json"),
      // Not the computer's own speakers and microphone or the network's, whatever computer runs
      // the tests.
      `${JSON.stringify({ sounds: { enabled: false }, macAudio: false, computerAudio: false, findSpeakers: false, findCameras: false })}\n`,
    );
    lines = [];
    running = undefined;
  });

  afterEach(async () => {
    stop?.();
    await running;
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  /** Starts Varys and resolves once it says it is running. */
  async function startVarys(version?: CheckoutVersion, models = offline) {
    const stopped = new Promise<void>((resolve) => {
      stop = resolve;
    });
    running = start(
      { port: 0, verbose: false },
      {
        paths: varysPaths(env),
        env,
        output: { out: (line) => lines.push(line), err: (line) => lines.push(line) },
        stop: stopped,
        version: async () => version,
        models,
      },
    );
    await vi.waitFor(() => expect(lines).toContain("Varys is running."), {
      timeout: 10_000,
      interval: 5,
    });
  }

  it("comes up with nothing set up, and says what is off", async () => {
    await startVarys();
    expect(lines[0]).toBe("Starting Varys…");
    const off = lines.filter((line) => line.startsWith("  ! "));
    expect(off.join("\n")).toMatch(/Person detection is off: .*not installed/);
    expect(off.join("\n")).toMatch(/Speech output is off: .*API key/);
    expect(lines).toContainEqual(expect.stringMatching(/^ {2}Hears: +off$/));
    expect(lines).toContainEqual(expect.stringMatching(/^ {2}Sees: +off$/));
    expect(lines).toContainEqual(expect.stringMatching(/^ {2}Speaks: +off$/));
    expect(lines).toContainEqual(expect.stringMatching(/things are off: see the ! lines above/));
    // Every part started before the app reaches it safely, e.g. the look at config.json's devices.
    expect(lines.join("\n")).not.toMatch(/couldn't read config\.json's devices/);
  });

  it("fetches a model that is missing or cut short before the rest starts", async () => {
    let installed = false;
    await startVarys(undefined, async () => [
      {
        label: "wake word (test-kws)",
        background: false,
        bytes: 3_000_000,
        installed: async () => installed,
        install: async (progress) => {
          progress(1_000_000, 3_000_000);
          progress(3_000_000, 3_000_000);
          installed = true;
        },
      },
      {
        label: "sound detector (test-sounds)",
        background: true,
        bytes: 1,
        installed: async () => false,
        install: async () => {
          throw new Error("a background model is fetched by the part that uses it");
        },
      },
    ]);
    expect(installed).toBe(true);
    const getting = lines.indexOf(
      "  Getting the wake word model again (3 MB): it's missing or was cut short.",
    );
    expect(getting).toBeGreaterThan(0);
    expect(lines.slice(getting + 1, getting + 3)).toEqual([
      "  wake word: 1 MB of 3 MB",
      "  The wake word model is ready.",
    ]);
    expect(lines.indexOf("Varys is running.")).toBeGreaterThan(getting);
  });

  it("runs on the last settings that worked when config.json has a mistake", async () => {
    await startVarys();
    stop();
    await running;
    // An edit leaves config.json broken.
    await writeFile(join(home, ".varys", "config.json"), '{ "sounds": { "enabled": false ');
    lines = [];
    await startVarys();
    expect(lines).toContainEqual(
      expect.stringMatching(
        /^ {2}! config\.json has a mistake, so Varys runs on the last settings that worked until it's fixed: /,
      ),
    );
  });

  it("starts anyway when a missing model can't be downloaded, and says so", async () => {
    await startVarys();
    expect(lines).toContain(
      "  ! Couldn't download the wake word (test-kws) model (no internet connection); Varys tries again next time it starts.",
    );
  });

  it("says which commit runs, and loudly how to update when it is behind", async () => {
    await startVarys({
      commit: "1a2b3c4",
      date: "2026-11-15 19:26",
      behind: 200,
      fetched: true,
      detached: true,
      root: "/Users/alex/Varys-test",
    });
    expect(lines).toContainEqual(
      expect.stringMatching(
        /^ {2}! YOU ARE 200 CHANGES BEHIND the newest Varys\. Update, then start again: cd \/Users\/alex\/Varys-test && git fetch origin && git checkout -f --detach origin\/main && npm ci/,
      ),
    );
    expect(lines).toContain(
      "  Version:  1a2b3c4 from 2026-11-15 19:26, 200 changes behind the newest",
    );
  });

  it("sends this computer's browser to the console, and answers its tools while running", async () => {
    await startVarys();
    const port = lines.join("\n").match(/Console: +http:\/\/localhost:(\d+)\/console\//)?.[1];
    expect(port).toBeDefined();
    // The pages themselves come from the build; the server is up whether or not they are built.
    const root = await fetch(`http://localhost:${port}/`, { redirect: "manual" });
    expect(root.headers.get("location")).toBe("/console/");

    const client = createControlClient({ home: env.VARYS_HOME as string });
    expect(await client.places()).toEqual([expect.objectContaining({ id: "home" })]);
  });

  it("refuses to start a second Varys while one is running, and leaves the first alone", async () => {
    await startVarys();
    const second: string[] = [];
    await expect(
      start(
        { port: 0, verbose: false },
        {
          paths: varysPaths(env),
          env,
          output: { out: (line) => second.push(line), err: (line) => second.push(line) },
          stop: new Promise<void>(() => {}),
          version: async () => undefined,
          models: offline,
        },
      ),
    ).rejects.toThrow(/already running/);
    expect(second).toEqual([]);
    const client = createControlClient({ home: env.VARYS_HOME as string });
    expect(await client.places()).toEqual([expect.objectContaining({ id: "home" })]);
  });

  it("stops when asked, and lets go of its port and control file", async () => {
    await startVarys();
    const client = createControlClient({ home: env.VARYS_HOME as string });
    await client.places();
    const started = performance.now();
    stop();
    expect(await running).toBe(0);
    expect(performance.now() - started).toBeLessThan(3000);
    expect(lines.at(-1)).toBe("Stopping Varys…");
    await expect(access(controlFilePath({ home: env.VARYS_HOME as string }))).rejects.toThrow();
    await expect(client.places()).rejects.toThrow(NotRunningError);
  });

  it("stops cleanly when the live view or setup asks it to, as Ctrl+C does", async () => {
    await startVarys();
    // Asked over the control endpoint, where Windows would otherwise end it with no shutdown.
    await createControlClient({ home: env.VARYS_HOME as string }).stop();
    expect(await running).toBe(0);
    expect(lines.at(-1)).toBe("Stopping Varys…");
    await expect(access(controlFilePath({ home: env.VARYS_HOME as string }))).rejects.toThrow();
  });

  it("answers `varys stop` until everything it started has stopped", async () => {
    await startVarys();
    const port = lines.join("\n").match(/Console: +http:\/\/localhost:(\d+)\/console\//)?.[1];
    const client = createControlClient({ home: env.VARYS_HOME as string });
    expect(await stopRunningVarys(client, { checkMs: 1 })).toBe("stopped");
    // A `varys start` right after finds the console's port free, not still held by this one.
    await expect(fetch(`http://localhost:${port}/`, { redirect: "manual" })).rejects.toThrow();
    expect(await running).toBe(0);
  });

  it("stops cleanly when its terminal window closes, even as it says it runs", async () => {
    const listening = () =>
      ["SIGINT", "SIGTERM", "SIGHUP"].map((signal) => process.listenerCount(signal));
    const before = listening();
    // Stopped by signals, as `varys start` is in a terminal.
    const out = (line: string) => {
      lines.push(line);
      // Closing the window hangs up the terminal: Node's own answer to that ends the process at
      // once, before Varys stops what it started. The window may close the moment Varys says it
      // runs, while it still starts its last parts.
      if (line === "Varys is running.") process.emit("SIGHUP");
    };
    running = start(
      { port: 0, verbose: false },
      { paths: varysPaths(env), env, output: { out, err: out }, models: offline },
    );
    expect(await running).toBe(0);
    expect(lines.at(-1)).toBe("Stopping Varys…");
    // Nothing is left listening for the next Ctrl+C.
    expect(listening()).toEqual(before);
  });

  /**
   * The servers, connections, child processes and pipes that would keep `varys start` from
   * exiting. A server closed a moment ago lets go of its handle on the next turn of the loop.
   */
  const holding = () =>
    process
      .getActiveResourcesInfo()
      .filter((kind) => /^(TCP|Pipe|Process|UDP)/.test(kind))
      .sort();

  it("leaves nothing running once it has stopped", async () => {
    const before = holding();
    await startVarys();
    stop();
    expect(await running).toBe(0);
    await vi.waitFor(() => expect(holding()).toEqual(before));
  });

  /** Starts Varys where a step after the server's start fails, and waits for it to give up. */
  async function failedStart() {
    const before = holding();
    await expect(
      start(
        { port: 0, verbose: false },
        {
          paths: varysPaths(env),
          env,
          output: { out: (line) => lines.push(line), err: (line) => lines.push(line) },
          stop: new Promise<void>(() => {}),
          version: async () => undefined,
          models: offline,
        },
      ),
    ).rejects.toThrow();
    expect(lines).toContain("Starting Varys…");
    return before;
  }

  it("stops what it started when it can't write its control file, so `varys start` exits", async () => {
    await mkdir(controlFilePath({ home: env.VARYS_HOME as string }));
    const before = await failedStart();
    await vi.waitFor(() => expect(holding()).toEqual(before));
  });

  it("stops what it started when its routines can't be read, so `varys start` exits", async () => {
    const paths = varysPaths(env);
    await mkdir(paths.agent, { recursive: true });
    await writeFile(paths.routines, "a file where the routines folder belongs");
    const before = await failedStart();
    await vi.waitFor(() => expect(holding()).toEqual(before));
    await expect(access(controlFilePath({ home: env.VARYS_HOME as string }))).rejects.toThrow();
  });
});

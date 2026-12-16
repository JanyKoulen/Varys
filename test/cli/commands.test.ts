import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compactToolInput } from "../../src/chats/approve.js";
import type { CommandContext } from "../../src/cli/command.js";
import { varysNote } from "../../src/cli/commands/notify.js";
import { run } from "../../src/cli/run.js";
import {
  type ControlClient,
  ControlError,
  NotRunningError,
} from "../../src/control/control-client.js";
import { type PhotoResponse, retryFileName } from "../../src/control/control-protocol.js";
import { varysPaths } from "../../src/core/paths.js";
import { keyFingerprint, loadOrCreateCertificate } from "../../src/server/certificate.js";

function fakeClient(
  options: {
    failWith?: Error;
    approval?: "allow" | "deny" | "unclear" | "never";
    photo?: PhotoResponse;
    /** What `allowed` answers. */
    retry?: boolean;
    /** Varys is answering in today's chat, so it can't let go of it. */
    busy?: boolean;
  } = {},
) {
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
      return {};
    },
    async look(request) {
      calls.push(["look", request]);
      check();
      return { jpeg: new Uint8Array([1, 2, 3]) };
    },
    async photo(request) {
      calls.push(["photo", request]);
      check();
      return (
        options.photo ?? {
          path: "/p/2026-10-18_08-30-00.jpg",
          width: 4032,
          height: 3024,
          preview: "",
        }
      );
    },
    async ask(request) {
      calls.push(["ask", request]);
      check();
      return "tomorrow";
    },
    async approve(request, signal) {
      calls.push(["approve", request]);
      check();
      if (options.approval === "never") {
        // Answers only when stopped, like Varys when the user taps the prompt.
        await new Promise((resolve) => signal?.addEventListener("abort", resolve));
        throw new ControlError("Varys isn't running.");
      }
      return { decision: options.approval ?? "allow", answer: "yes" };
    },
    async allowed(request) {
      calls.push(["allowed", request]);
      check();
      return options.retry ?? false;
    },
    async notify(request) {
      calls.push(["notify", request]);
      check();
    },
    async emit(request) {
      calls.push(["emit", request]);
      check();
    },
    async when(request) {
      calls.push(["when", request]);
      check();
      // Only the user's spoken yes makes a wait's message go out unasked.
      const { sendOk: _, ...asked } = request;
      return { id: "w1", by: "a script", until: Date.UTC(2026, 10, 2, 18, 0), ...asked };
    },
    async now(request) {
      calls.push(["now", request]);
      return "At 21:42 in home:\n- In view (desk): someone, since 21:40.";
    },
    async observe(request) {
      calls.push(["observe", request]);
      return {
        text: "Watched home for 3:00.",
        frames: [
          { at: 1, note: "0:00 (21:40:00): nobody in view, still", image: "/9g=" },
          { at: 2, note: "1:10 (21:41:10): someone in view, moving", image: "/9k=" },
        ],
      };
    },
    async cancelWhen(event) {
      calls.push(["cancelWhen", event]);
      return event === "doorbell" ? [{ id: "w1", event, by: "Claude", until: 0 }] : [];
    },
    async watches() {
      return [
        { id: "w1", event: "doorbell", say: "Someone's at the door.", by: "Claude", until: 0 },
      ];
    },
    async letGo() {
      calls.push(["letGo"]);
      check();
      return options.busy !== true;
    },
    async reset() {
      calls.push(["reset"]);
      check();
    },
    async stop() {
      calls.push(["stop"]);
      check();
    },
    async tell(request) {
      calls.push(["tell", request]);
      return "Told app; its answer is said when it comes.";
    },
    async checkIn(request) {
      return request.agent.name;
    },
    async checkOut(request) {
      calls.push(["checkOut", request]);
      check();
    },
    async status(request) {
      calls.push(["status", request]);
      check();
    },
    async agents(request) {
      calls.push(["agents", request]);
      check();
      const open = [
        {
          id: "a1",
          name: "app",
          state: "working" as const,
          note: "Fix the zap.",
          lastActive: 2000,
          socket: "/tmp/cc-socks/1.sock",
        },
        { id: "a2", name: "site", lastActive: 1000 },
      ];
      return request?.withinMs === undefined
        ? open
        : [...open, { id: "a3", name: "api", state: "ended", lastActive: 500 }];
    },
    async rename(agent, name) {
      calls.push(["rename", agent, name]);
      return agent === "app" ? "Claude in app" : undefined;
    },
    async sensors() {
      return [];
    },
    async use(request) {
      calls.push(["use", request]);
      check();
      return request.device === undefined
        ? { place: "home", ready: true }
        : { place: "home", device: { id: "p1", name: "Sam's iPhone" }, ready: true };
    },
    async share(request) {
      calls.push(["share", request]);
      check();
      return { device: { id: "tv", name: "Living room TV" }, shared: request.shared };
    },
    async nearby() {
      check();
      return [];
    },
    async places() {
      check();
      return [
        {
          id: "home",
          name: "This computer",
          chosen: { camera: "Sam's iPhone" },
          using: { microphone: { id: "computer", name: "This computer" } },
          options: {
            microphone: [{ id: "computer", name: "This computer" }],
            camera: [],
            speaker: [
              { id: "cast-living-room-speaker", name: "Living room speaker" },
              { id: "cast-tv", name: "Living room TV", model: "TV" },
            ],
          },
          shared: ["cast-tv"],
        },
      ];
    },
    async handOff() {
      return "";
    },
    async openChat() {
      return "";
    },
    async screen(request) {
      calls.push(["screen", request]);
      check();
      return "Scrolled down 2 pages.";
    },
    async typed() {
      return "";
    },
    async pair() {
      check();
      return {
        links: [`https://192.168.1.50:8443/sensor/#pair=${"c".repeat(43)}`],
        expiresAt: new Date(2026, 9, 18, 8, 40).getTime(),
      };
    },
    async watch() {
      check();
    },
    async learn(request, onUpdate) {
      calls.push(["learn", request]);
      check();
      if (request.what === "face") throw new ControlError("No camera is on.");
      onUpdate?.({ what: "voice", samples: 0, needed: 3, started: false });
      onUpdate?.({ what: "voice", samples: 0, needed: 3, started: true });
      onUpdate?.({ what: "voice", samples: 1, needed: 3, started: true, note: "Heard 1 of 3." });
      onUpdate?.({ what: "voice", samples: 1, needed: 3, started: true, note: "Heard 1 of 3." });
      onUpdate?.({ what: "voice", samples: 3, needed: 3, started: true, note: "Heard 3 of 3." });
      return {
        what: "voice",
        learned: true,
        samples: 3,
        needed: 3,
        text: "Varys knows your voice now.",
      };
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
    options: {
      client?: ControlClient;
      env?: NodeJS.ProcessEnv;
      stdin?: string;
      answered?: CommandContext["answered"];
      inFront?: CommandContext["inFront"];
      interactive?: boolean;
      openLink?: CommandContext["openLink"];
      openInDesktop?: CommandContext["openInDesktop"];
    } = {},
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
      findHarness: async () => ({ pid: 4242, agent: "claude-code" }),
      ...(options.answered === undefined ? {} : { answered: options.answered }),
      inFront: options.inFront ?? (async () => false),
      ...(options.interactive === undefined ? {} : { interactive: options.interactive }),
      ...(options.openLink === undefined ? {} : { openLink: options.openLink }),
      // Never the real Claude app from a test.
      openInDesktop: options.openInDesktop,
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

  it("calls a mistake in Varys's own code a bug, shows where it happened and where to report it", async () => {
    const { client } = fakeClient({
      failWith: new TypeError("Cannot read properties of undefined (reading 'text')"),
    });
    const result = await exec(["say", "hi"], { client });
    expect(result.code).toBe(1);
    const lines = result.err.split("\n");
    expect(lines[0]).toBe(
      "A bug in Varys stopped this: Cannot read properties of undefined (reading 'text')",
    );
    expect(lines[1]).toMatch(/^\s+at /);
    expect(lines.at(-1)).toMatch(/^This isn't something you did\. Please report it at https:\/\//);
  });

  it("explains a network failure instead of calling it a bug", async () => {
    const failed = new TypeError("fetch failed", {
      cause: Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }),
    });
    const result = await exec(["say", "hi"], { client: fakeClient({ failWith: failed }).client });
    expect(result).toMatchObject({
      code: 1,
      err: "couldn't find the server: is this computer online?",
    });
  });

  it("leaves Node's own errors about what the user gave as they are, not as bugs", async () => {
    const invalid = Object.assign(new TypeError("Invalid URL"), { code: "ERR_INVALID_URL" });
    const result = await exec(["say", "hi"], { client: fakeClient({ failWith: invalid }).client });
    expect(result).toMatchObject({ code: 1, err: "Invalid URL" });
  });

  it("says the disk is full in plain words when a write finds no space", async () => {
    const full = Object.assign(new Error("ENOSPC: no space left on device, write"), {
      code: "ENOSPC",
    });
    const result = await exec(["say", "hi"], { client: fakeClient({ failWith: full }).client });
    expect(result).toMatchObject({
      code: 1,
      err: "The disk is full, so Varys can't save its files. Free some space, then try again.",
    });
  });

  it("says where config.json is and what to run once it has a problem fixed", async () => {
    await writeFile(join(home, "config.json"), JSON.stringify({ agent: { default: "hermes" } }));
    const { client } = fakeClient({ failWith: new NotRunningError() });
    const result = await exec(["use"], { client });
    expect(result.code).toBe(1);
    expect(result.err).toContain("config.json has problems");
    expect(result.err).toContain(
      `Fix that in ${join(home, "config.json")}, then run \`varys use\` again. \`varys doctor\` checks the whole file.`,
    );
  });

  it("does one move on the screen, from words", async () => {
    const { client, calls } = fakeClient();
    const result = await exec(["screen", "scroll", "down", "2"], { client });
    expect(result).toMatchObject({ code: 0, out: "Scrolled down 2 pages." });
    await exec(["screen", "press", "Send", "later"], { client });
    await exec(["screen", "press", "4"], { client });
    await exec(["screen", "keys", "down", "--repeat", "3"], { client });
    await exec(["screen", "list"], { client });
    expect(calls).toEqual([
      ["screen", { steps: [{ scroll: "down", pages: 2 }] }],
      ["screen", { steps: [{ press: "Send later" }] }],
      ["screen", { steps: [{ press: 4 }] }],
      ["screen", { steps: [{ keys: "down", repeat: 3 }] }],
      ["screen", { steps: [{ list: true }] }],
    ]);
    expect((await exec(["screen", "scroll", "sideways"], { client })).code).toBe(2);
    expect((await exec(["screen", "fly"], { client })).code).toBe(2);
    expect((await exec(["screen", "type"], { client })).code).toBe(2);
  });

  it("picks a device for a role in the running Varys", async () => {
    const { client, calls } = fakeClient();
    const result = await exec(["use", "cam", "phone"], { client });
    expect(result.code).toBe(0);
    expect(calls).toEqual([["use", { role: "camera", device: "phone" }]]);
    expect(result.out).toBe("Using the camera of Sam's iPhone.");
    await exec(["use", "speaker", "auto", "--place", "garage"], { client });
    expect(calls.at(-1)).toEqual(["use", { role: "speaker", place: "garage" }]);
    expect((await exec(["use", "nose", "phone"], { client })).code).toBe(2);
  });

  it("lists what each role uses", async () => {
    const result = await exec(["use"]);
    expect(result.out.split("\n")).toEqual([
      "Microphone: automatic (using This computer)",
      "Camera: Sam's iPhone, not on (none on)",
      "Speaker: automatic (none on) · also on: Living room speaker, Living room TV (shared)",
    ]);
  });

  it("says a speaker is shared or the user's own", async () => {
    const { client, calls } = fakeClient();
    const shared = await exec(["use", "speaker", "Living", "room", "TV", "--shared"], { client });
    expect(shared.code).toBe(0);
    expect(shared.out).toContain("Living room TV is shared");
    expect(calls).toContainEqual(["share", { device: "Living room TV", shared: true }]);
    const mine = await exec(["use", "speaker", "TV", "--personal"], { client });
    expect(mine.out).toContain("Living room TV is yours");
    for (const wrong of [
      ["use", "camera", "TV", "--shared"],
      ["use", "speaker", "--shared"],
      ["use", "speaker", "TV", "--shared", "--personal"],
    ]) {
      expect((await exec(wrong, { client })).code).toBe(2);
    }
  });

  it("keeps a shared speaker in config.json while Varys isn't running", async () => {
    await writeFile(
      join(home, "config.json"),
      JSON.stringify({
        castSpeakers: [{ name: "Kitchen speaker" }],
        personalSpeakers: ["Kitchen speaker"],
      }),
    );
    const { client } = fakeClient({ failWith: new NotRunningError() });
    const result = await exec(["use", "speaker", "kitchen", "--shared"], { client });
    expect(result.code).toBe(0);
    expect(result.out).toContain("Kitchen speaker is shared");
    expect(JSON.parse(await readFile(join(home, "config.json"), "utf8"))).toEqual({
      castSpeakers: [{ name: "Kitchen speaker" }],
      sharedSpeakers: ["Kitchen speaker"],
    });
  });

  it("keeps a pick in config.json while Varys isn't running", async () => {
    const { openDeviceStore } = await import("../../src/server/devices.js");
    const store = await openDeviceStore(join(home, "devices.json"));
    await store.add("Sam's iPhone");
    await writeFile(
      join(home, "config.json"),
      JSON.stringify({
        agent: { default: "codex" },
        places: { home: { devices: "all", folders: "all", speaker: "computer" } },
      }),
    );
    const { client } = fakeClient({ failWith: new NotRunningError() });
    const result = await exec(["use", "camera", "iphone"], { client });
    expect(result.code).toBe(0);
    expect(result.out).toContain("Sam's iPhone from the next start");
    expect(JSON.parse(await readFile(join(home, "config.json"), "utf8"))).toEqual({
      agent: { default: "codex" },
      places: {
        home: { devices: "all", folders: "all", camera: "Sam's iPhone", speaker: "computer" },
      },
    });
    const unknown = await exec(["use", "mic", "toaster"], { client });
    expect(unknown.code).toBe(1);
    // A Mac, Linux or Windows computer also lists its own speakers and microphone.
    expect(unknown.err).toMatch(
      /^No device called "toaster"\. Devices: ((Mac|Computer) speakers and mic, )?This computer, Sam's iPhone\.$/,
    );
  });

  it("shows a speaker kept by its id by its name while Varys isn't running", async () => {
    await writeFile(
      join(home, "config.json"),
      JSON.stringify({
        castSpeakers: [{ name: "Hall Mini", id: "0f1e2d" }],
        places: { home: { devices: "all", folders: "all", speaker: "cast-0f1e2d" } },
      }),
    );
    const { client } = fakeClient({ failWith: new NotRunningError() });
    const result = await exec(["use"], { client });
    expect(result.out.split("\n")).toContain("Speaker: Hall Mini");
    const picked = await exec(["use", "speaker", "hall mini"], { client });
    expect(picked.out).toBe("Varys uses the speaker of Hall Mini from the next start.");
    const kept = JSON.parse(await readFile(join(home, "config.json"), "utf8"));
    expect(kept.places.home.speaker).toBe("cast-0f1e2d");
  });

  it("gives a pairing code for a device without a browser, and where it connects", async () => {
    const result = await exec(["pair"]);
    expect(result.code).toBe(0);
    expect(result.out.trim().split("\n")).toEqual([
      "Pairing code, for one device within 10 minutes:",
      `  ${"c".repeat(43)}`,
      `  A phone opens: https://192.168.1.50:8443/sensor/#pair=${"c".repeat(43)}`,
      "  A device connects to: wss://192.168.1.50:8443/ws/sensor",
      "How a device pairs and talks to Varys: docs/devices.md in the Varys folder.",
      "To add a phone, press p in the Varys view or use Add a phone in `varys console`.",
    ]);
  });

  it("gives the fingerprint of Varys's key, for a device to pin", async () => {
    const { cert } = await loadOrCreateCertificate(join(home, "certs"), {
      hostnames: ["localhost"],
      addresses: ["192.168.1.50"],
    });
    const result = await exec(["pair"]);
    expect(result.out).toContain(`  Its key's SHA-256 fingerprint: ${keyFingerprint(cert)}\n`);
  });

  it("starts fresh", async () => {
    const { client, calls } = fakeClient();
    const result = await exec(["reset"], { client });
    expect(result.code).toBe(0);
    expect(result.out).toContain("Started fresh");
    expect(calls).toEqual([["reset"]]);
  });

  it("opens today's conversation as a copy in the general folder", async () => {
    expect((await exec(["today"])).out).toBe("Nothing has been said to Varys today yet.");
    const { createDayBook, dayBookFile } = await import("../../src/memory/day-session.js");
    const book = createDayBook({ file: dayBookFile(varysPaths({ VARYS_HOME: home })) });
    book.save({ day: "2026-10-18", agent: "claude-code", sessionId: "day-1" });
    const result = await exec(["today", "--print"]);
    expect(result.code).toBe(0);
    expect(result.out).toBe(
      `cd '${join(home, "Varys General")}' && claude --resume day-1 --fork-session`,
    );
    // Yesterday's isn't today's.
    book.save({ day: "2026-10-17", agent: "claude-code", sessionId: "day-0" });
    expect((await exec(["today"])).out).toBe("Nothing has been said to Varys today yet.");
  });

  it("opens today's chat itself where it shows in the Claude app", async () => {
    const { createDayBook, dayBookFile } = await import("../../src/memory/day-session.js");
    const book = createDayBook({ file: dayBookFile(varysPaths({ VARYS_HOME: home })) });
    const url = "https://claude.ai/code/session_day1";
    book.save({
      day: "2026-10-18",
      agent: "claude-code",
      sessionId: "day-1",
      shown: { id: "session_day1", url, name: "Varys, Saturday Oct 18" },
    });
    const line = `Today's chat is in the Claude app, as "Varys, Saturday Oct 18": ${url}`;
    expect((await exec(["today", "--print"])).out).toBe(line);
    const opened: string[] = [];
    const result = await exec(["today"], {
      interactive: true,
      openLink: async (link: string) => {
        opened.push(link);
      },
    });
    expect(result).toMatchObject({ code: 0, out: line });
    expect(opened).toEqual([url]);
  });

  it("opens today's chat in the Claude desktop app where it is installed", async () => {
    const { createDayBook, dayBookFile } = await import("../../src/memory/day-session.js");
    const book = createDayBook({ file: dayBookFile(varysPaths({ VARYS_HOME: home })) });
    book.save({ day: "2026-10-18", agent: "claude-code", sessionId: "day-1" });
    const opened: string[][] = [];
    const result = await exec(["today"], {
      interactive: true,
      openInDesktop: async (sessionId, folder) => {
        opened.push([sessionId, folder]);
      },
    });
    expect(result).toMatchObject({
      code: 0,
      out: `Opened today's chat in the Claude app, as "Varys, Sunday Oct 18".`,
    });
    expect(opened).toEqual([["day-1", join(home, "Varys General")]]);
    // The app runs it from now on: Varys carries the day on in a copy.
    expect(book.saved()?.handedOver).toBe(true);
    // --print still only says where it is.
    const printed = await exec(["today", "--print"], {
      openInDesktop: async () => {
        throw new Error("not for --print");
      },
    });
    expect(printed.out).toBe(
      `cd '${join(home, "Varys General")}' && claude --resume day-1 --fork-session`,
    );
  });

  it("has Varys let go of today's chat first, and waits while it answers there", async () => {
    const { createDayBook, dayBookFile } = await import("../../src/memory/day-session.js");
    const book = createDayBook({ file: dayBookFile(varysPaths({ VARYS_HOME: home })) });
    book.save({ day: "2026-10-18", agent: "claude-code", sessionId: "day-1" });
    const opened: string[] = [];
    const openInDesktop = async (sessionId: string) => {
      opened.push(sessionId);
    };
    const quiet = fakeClient();
    expect(
      (await exec(["today"], { interactive: true, client: quiet.client, openInDesktop })).code,
    ).toBe(0);
    expect(quiet.calls).toEqual([["letGo"]]);
    expect(opened).toEqual(["day-1"]);

    book.save({ day: "2026-10-18", agent: "claude-code", sessionId: "day-1" });
    const busy = await exec(["today"], {
      interactive: true,
      client: fakeClient({ busy: true }).client,
      openInDesktop,
    });
    expect(busy).toMatchObject({ code: 1 });
    expect(busy.out).toContain("Varys is answering in today's chat right now");
    expect(opened).toHaveLength(1);

    // Varys not running: the app opens it all the same.
    const off = fakeClient({ failWith: new Error("not running") });
    expect(
      (await exec(["today"], { interactive: true, client: off.client, openInDesktop })).code,
    ).toBe(0);
    expect(opened).toHaveLength(2);
  });

  it("says so, and opens no copy, while Varys still has today's chat open", async () => {
    const { createDayBook, dayBookFile } = await import("../../src/memory/day-session.js");
    const { openElsewhere } = await import("../../src/chats/desktop-app.js");
    const book = createDayBook({ file: dayBookFile(varysPaths({ VARYS_HOME: home })) });
    book.save({ day: "2026-10-18", agent: "claude-code", sessionId: "day-1" });
    const result = await exec(["today"], {
      interactive: true,
      openInDesktop: async () => {
        throw new Error(openElsewhere);
      },
    });
    expect(result.code).toBe(1);
    expect(result.out).toContain("Varys is still using today's chat");
    expect(book.saved()?.handedOver).toBeUndefined();
  });

  it("falls back to the usual way when the Claude app can't open the chat", async () => {
    const { createDayBook, dayBookFile } = await import("../../src/memory/day-session.js");
    const book = createDayBook({ file: dayBookFile(varysPaths({ VARYS_HOME: home })) });
    const url = "https://claude.ai/code/session_day1";
    book.save({
      day: "2026-10-18",
      agent: "claude-code",
      sessionId: "day-1",
      shown: { id: "session_day1", url, name: "Varys, Saturday Oct 18" },
    });
    const links: string[] = [];
    const result = await exec(["today"], {
      interactive: true,
      openInDesktop: async () => {
        throw new Error("no --desktop");
      },
      openLink: async (link: string) => {
        links.push(link);
      },
    });
    expect(result.code).toBe(0);
    expect(result.err).toContain("Could not open it in the Claude app (no --desktop).");
    expect(links).toEqual([url]);
  });

  it("prints the last conversation from today's trace", async () => {
    const logs = join(home, "logs");
    await mkdir(logs, { recursive: true });
    await writeFile(
      join(logs, "varys-2026-10-18.log"),
      [
        "08:00:00  heard Hey Varys on Phone, listening…",
        "08:00:05  conversation ended (closed)",
        "08:10:00  heard Hey Varys on Phone, listening…",
        '08:10:02  Phone heard: "what\'s the weather"',
        "",
      ].join("\n"),
    );
    const last = await exec(["trace"]);
    expect(last.code).toBe(0);
    expect(last.out).toContain('Phone heard: "what\'s the weather"');
    expect(last.out).not.toContain("08:00:05");
    expect((await exec(["trace", "--all"])).out).toContain("08:00:05");
  });

  it("prints what agents and devices sent without the terminal's control codes", async () => {
    const logs = join(home, "logs");
    await mkdir(logs, { recursive: true });
    // An agent's message that would set the clipboard and clear the screen, as Varys traced it.
    await writeFile(
      join(logs, "varys-2026-10-18.log"),
      '08:10:00  Claude Code reported "Done.\u001b]52;c;aGk=\u0007\u001b[2J Bye\u0007"\n',
    );
    const result = await exec(["trace"]);
    expect(result.out).toContain('Claude Code reported "Done. Bye"');
    expect(result.out).not.toContain("\u001b");
    expect(result.out).not.toContain("\u0007");
  });

  it("leaves the profile and ignored words out of the trace, unless asked for them", async () => {
    const logs = join(home, "logs");
    await mkdir(logs, { recursive: true });
    await writeFile(
      join(logs, "varys-2026-10-18.log"),
      [
        "08:10:00  heard Hey Varys on Phone, listening…",
        '08:10:01  stayed quiet about "the alarm code is 4471": it wasn\'t your voice, like a TV or someone else',
        "08:10:02  asked claude-code",
        "    what's the weather",
        "    What Varys knows about the user (memory/profile.md):",
        "    <profile>",
        "    Name: Sam Lee, sam@example.com",
        "    </profile>",
        "",
      ].join("\n"),
    );

    for (const args of [["trace"], ["trace", "--all"]]) {
      const shared = await exec(args);
      expect(shared.code).toBe(0);
      expect(shared.out).toContain("    what's the weather");
      expect(shared.out).toContain('stayed quiet about "[5 words]"');
      expect(shared.out).not.toContain("4471");
      expect(shared.out).not.toContain("Sam Lee");
      expect(shared.out).toContain(
        "your profile and the words Varys ignored are left out, --private shows them",
      );
    }
    const everything = await exec(["trace", "--private"]);
    expect(everything.out).toContain("4471");
    expect(everything.out).toContain("Name: Sam Lee, sam@example.com");
    expect(everything.out).not.toContain("left out");
  });

  it("sums up how fast Varys answered over the last week's traces", async () => {
    const logs = join(home, "logs");
    await mkdir(logs, { recursive: true });
    await writeFile(
      join(logs, "varys-2026-10-16.log"),
      [
        "22:15:48  +9.9s the user's words, as handed on:",
        "22:15:52  +13.9s Claude's first words",
        "",
      ].join("\n"),
    );
    await writeFile(
      join(logs, "varys-2026-10-18.log"),
      [
        "08:10:03  timing of the live voice's reply, from when the user stopped: words +0.8s, sentence ready +1.0s, sound +1.4s",
        "08:10:09  timing of Claude's answer, from when the user stopped: handed to Claude +1.2s, words +3.0s, sentence ready +3.2s, sound +3.9s",
        "08:11:03  timing of the live voice's reply, from when the user stopped: words +0.6s, sentence ready +0.7s, sound +1.0s",
        "",
      ].join("\n"),
    );
    const result = await exec(["trace", "--timing"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain(
      "The live voice's reply:\n  words: middle 0.6s, slow end 0.8s (2 replies)",
    );
    expect(result.out).toContain("  handed to the agent: middle 1.2s");
    expect(result.out).toContain("  sound: middle 3.9s, slow end 3.9s (1 reply)");
    expect(result.out).toContain("The agent's answer, from the hand-off:\n  words: middle 4.0s");
  });

  it("sums up only what came since Varys last started, when asked", async () => {
    const logs = join(home, "logs");
    await mkdir(logs, { recursive: true });
    const line = (seconds: number) =>
      `timing of the live voice's reply, from when the user stopped: words +${seconds}s, sound +${seconds}s`;
    await writeFile(
      join(logs, "varys-2026-10-17.log"),
      ["", "==== Varys started Sat Oct 17 2026 23:50:00", `23:55:00  ${line(3)}`, ""].join("\n"),
    );
    await writeFile(
      join(logs, "varys-2026-10-18.log"),
      [
        `00:05:00  ${line(2.5)}`,
        "",
        "==== Varys started Sun Oct 18 2026 08:00:00",
        `08:10:00  ${line(1.5)}`,
        `08:11:00  ${line(1.7)}`,
        "",
      ].join("\n"),
    );
    const result = await exec(["trace", "--timing", "--since-start"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("since Varys last started:");
    expect(result.out).toContain("  words: middle 1.5s, slow end 1.7s (2 replies)");
    const week = await exec(["trace", "--timing"]);
    expect(week.out).toContain("  words: middle 1.7s, slow end 3.0s (4 replies)");
  });

  it("says when nothing was traced today", async () => {
    const result = await exec(["trace"]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("Nothing traced today yet");
  });

  it("emits a custom event", async () => {
    const { client, calls } = fakeClient();
    const result = await exec(["emit", "--device", "desk", "build_failed", "3", "tests", "fail"], {
      client,
    });
    expect(result.code).toBe(0);
    expect(calls).toEqual([
      ["emit", { name: "build_failed", data: "3 tests fail", deviceId: "desk" }],
    ]);
  });

  it("refuses event names Varys can't use, and emits from its own runs", async () => {
    const { client, calls } = fakeClient();
    expect((await exec(["emit"], { client })).code).toBe(2);
    expect((await exec(["emit", "Lights On"], { client })).code).toBe(2);
    expect((await exec(["emit", "user_said"], { client })).err).toContain("Varys's own events");
    expect((await exec(["emit", "again"], { client, env: { VARYS_RUN: "r1" } })).code).toBe(1);
    expect(calls).toEqual([]);
  });

  it("needs text to say", async () => {
    expect((await exec(["say"])).code).toBe(2);
  });

  it("reports when Varys isn't running", async () => {
    const { client } = fakeClient({ failWith: new ControlError("Varys isn't running.") });
    const result = await exec(["say", "hello"], { client });
    expect(result).toMatchObject({ code: 1, err: "Varys isn't running." });
  });

  it("learns the user's voice, following the lesson line by line", async () => {
    const { client, calls } = fakeClient();
    const result = await exec(["learn", "voice", "--place", "desk"], { client });
    expect(result.code).toBe(0);
    expect(calls).toEqual([["learn", { what: "voice", place: "desk" }]]);
    expect(result.out.split("\n")).toEqual([
      "Read these out loud, one at a time, close to the microphone (or say anything you like):",
      '  "Hey Varys, what\'s the weather like this afternoon?"',
      '  "Hey Varys, tell me when someone rings the doorbell."',
      '  "Hey Varys, what did I miss while I was away?"',
      "  Getting ready…",
      "  Listening…",
      "  Heard 1 of 3.",
      "  Heard 3 of 3.",
      "✓ Varys knows your voice now.",
    ]);
  });

  it("learns both alone, and says why one couldn't be learned", async () => {
    const { client, calls } = fakeClient();
    const result = await exec(["learn"], { client });
    expect(result.code).toBe(1);
    expect(calls.map((call) => call[1])).toEqual([{ what: "voice" }, { what: "face" }]);
    expect(result.out).toContain("✓ Varys knows your voice now.");
    expect(result.out).toContain("Look at the camera for a few seconds");
    expect(result.err).toBe("! No camera is on.");
  });

  it("learns or forgets the face of someone the user names", async () => {
    const { client, calls } = fakeClient();
    const learning = await exec(["learn", "--name", " Anna "], { client });
    expect(learning.out).toContain("Have Anna look at the camera for a few seconds");
    expect(learning.err).toBe("! No camera is on.");
    await exec(["learn", "face", "--forget", "Anna"], { client });
    expect(calls.map((call) => call[1])).toEqual([
      { what: "face", name: "Anna" },
      { what: "face", name: "Anna", forget: true },
    ]);
    expect(await exec(["learn", "voice", "--name", "2pac"], { client })).toMatchObject({
      code: 2,
      err: "! a name is letters, e.g. Anna",
    });
    expect((await exec(["learn", "--name", "Anna", "--forget", "Ben"], { client })).code).toBe(2);
  });

  it("stops after the first lesson when Varys isn't running", async () => {
    const { client, calls } = fakeClient({ failWith: new NotRunningError() });
    const result = await exec(["learn"], { client });
    expect(result).toMatchObject({
      code: 1,
      err: "! Varys isn't running. Start it with `varys start`, then try again.",
    });
    expect(calls).toHaveLength(1);
  });

  it("needs voice or face to learn", async () => {
    expect((await exec(["learn", "smell"])).code).toBe(2);
    expect((await exec(["learn", "voice", "face"])).code).toBe(2);
  });

  it("saves a frame and prints its path", async () => {
    const result = await exec(["look"]);
    const path = join(
      home,
      "Varys General",
      ".frames",
      `look-${new Date(2026, 9, 18, 8, 30).getTime()}.jpg`,
    );
    expect(result).toMatchObject({ code: 0, out: path });
    expect(new Uint8Array(await readFile(path))).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("asks for a sharp still or the picture from when the user spoke, and says what to know about it", async () => {
    const { client, calls } = fakeClient();
    expect((await exec(["look", "--sharp", "--device", "desk"], { client })).code).toBe(0);
    expect((await exec(["look", "--spoke"], { client })).code).toBe(0);
    expect(calls).toEqual([
      ["look", { deviceId: "desk", sharp: true }],
      ["look", { spoke: true }],
    ]);
    const noted = {
      ...client,
      look: async () => ({ jpeg: new Uint8Array([1]), note: "This is the live frame." }),
    };
    const result = await exec(["look", "--spoke"], { client: noted });
    expect(result).toMatchObject({ code: 0, err: "This is the live frame." });
  });

  it("takes a full-quality photo and prints where Varys saved it", async () => {
    const { client, calls } = fakeClient();
    const result = await exec(["look", "--photo", "--device", "phone"], { client });
    expect(result).toMatchObject({ code: 0, out: "/p/2026-10-18_08-30-00.jpg" });
    expect(calls).toEqual([["photo", { deviceId: "phone" }]]);
  });

  it("says when the camera gave its live frame instead of a photo", async () => {
    const { client } = fakeClient({
      photo: {
        path: "/p/2026-10-18_08-30-00.jpg",
        width: 640,
        height: 360,
        preview: "",
        instead: "This camera only sends small live frames, so this is its live picture.",
      },
    });
    const result = await exec(["look", "--photo"], { client });
    expect(result).toMatchObject({
      code: 0,
      out: "/p/2026-10-18_08-30-00.jpg",
      err: expect.stringContaining("only sends small live frames"),
    });
  });

  it("prints what Varys senses right now", async () => {
    const { client, calls } = fakeClient();
    const result = await exec(["now", "--place", "desk"], { client });
    expect(result).toMatchObject({ code: 0, out: expect.stringContaining("someone, since 21:40") });
    expect(calls).toEqual([["now", { place: "desk" }]]);
    expect(await exec(["now", "--minutes", "30"], { client })).toMatchObject({ code: 0 });
    expect(await exec(["now", "--minutes", "half"], { client })).toMatchObject({
      code: 2,
      err: expect.stringContaining("--minutes takes a whole number from 1 to 60"),
    });
    expect(calls).toEqual([
      ["now", { place: "desk" }],
      ["now", { minutes: 30 }],
    ]);
  });

  it("watches for a while, prints what happened and saves the key frames", async () => {
    const { client, calls } = fakeClient();
    const result = await exec(["watch", "3m", "--frames", "2", "--place", "gym"], { client });
    const folder = join(home, "Varys General", ".frames");
    const time = new Date(2026, 9, 18, 8, 30).getTime();
    expect(result.code).toBe(0);
    expect(result.out.split("\n")).toEqual([
      "Watched home for 3:00.",
      `Frame at 0:00 (21:40:00): nobody in view, still: ${join(folder, `watch-${time}-1.jpg`)}`,
      `Frame at 1:10 (21:41:10): someone in view, moving: ${join(folder, `watch-${time}-2.jpg`)}`,
    ]);
    expect(new Uint8Array(await readFile(join(folder, `watch-${time}-1.jpg`)))).toEqual(
      new Uint8Array([0xff, 0xd8]),
    );
    expect(calls).toEqual([["observe", { seconds: 180, frames: 2, place: "gym" }]]);
    expect((await exec(["watch"])).code).toBe(2);
    expect((await exec(["watch", "2s"])).code).toBe(2);
    expect((await exec(["watch", "1m", "--frames", "9"])).code).toBe(2);
    expect((await exec(["watch", "1m", "--screen", "--place", "gym"])).code).toBe(2);
    expect((await exec(["watch", "5m", "--screen", "--frames", "8"], { client })).code).toBe(0);
    expect(calls.at(-1)).toEqual(["observe", { seconds: 300, frames: 8, screen: true }]);
  });

  it("asks and prints the answer", async () => {
    const { client, calls } = fakeClient();
    const result = await exec(["ask", "--timeout", "20s", "When", "is", "the", "dentist?"], {
      client,
    });
    expect(result).toMatchObject({ code: 0, out: "tomorrow" });
    expect(calls).toEqual([["ask", { question: "When is the dentist?", timeoutMs: 20_000 }]]);
  });

  it("passes words to a session and prints what happened", async () => {
    const { client, calls } = fakeClient();
    const result = await exec(["tell", "--to", "app", "the", "zap", "is", "back"], { client });
    expect(result.code).toBe(0);
    expect(result.out).toBe("Told app; its answer is said when it comes.");
    expect(calls).toEqual([["tell", { text: "the zap is back", to: "app" }]]);
    expect((await exec(["tell"], { client })).code).toBe(2);
  });

  it("rejects unknown options", async () => {
    const result = await exec(["say", "--loud", "hi"]);
    expect(result.code).toBe(2);
  });

  describe("notify", () => {
    const stop = JSON.stringify({ hook_event_name: "Stop", last_assistant_message: "All done." });

    it("forwards a hook payload from stdin and prints {}", async () => {
      const { client, calls } = fakeClient();
      const permission = JSON.stringify({
        hook_event_name: "Notification",
        notification_type: "permission_prompt",
        session_id: "s1",
        cwd: "/home/alex/app",
      });
      const result = await exec(["notify", "--source", "claude-code"], {
        client,
        stdin: permission,
        env: { CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/claude-s1.sock" },
      });
      expect(result).toMatchObject({ code: 0, out: "{}" });
      expect(calls).toEqual([
        ["notify", { source: "claude-code", message: "Claude Code needs your input in app." }],
        [
          "status",
          {
            end: false,
            event: "Notification",
            sessionId: "s1",
            folder: "/home/alex/app",
            state: "approval",
            needs: "permission",
            harnessPid: 4242,
            harness: "claude-code",
            socket: "/tmp/claude-s1.sock",
          },
        ],
      ]);
    });

    it("tells Varys the chat's title from its transcript, without the transcript's path", async () => {
      const { client, calls } = fakeClient();
      const folder = await mkdtemp(join(tmpdir(), "varys-notify-title-"));
      const transcript = join(folder, "s1.jsonl");
      await writeFile(
        transcript,
        `${JSON.stringify({ type: "custom-title", customTitle: "Garden plans", sessionId: "s1" })}\n`,
      );
      try {
        await exec(["notify", "--source", "claude-code"], {
          client,
          stdin: JSON.stringify({
            hook_event_name: "Stop",
            session_id: "s1",
            cwd: "/Users/alex/Varys",
            transcript_path: transcript,
            last_assistant_message: "Done.",
          }),
        });
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
      expect(calls).toEqual([
        [
          "status",
          {
            end: false,
            event: "Stop",
            sessionId: "s1",
            folder: "/Users/alex/Varys",
            state: "waiting",
            note: "Done.",
            reply: "Done.",
            harnessPid: 4242,
            harness: "claude-code",
            title: "Garden plans",
          },
        ],
      ]);
    });

    it("hands a Claude Code turn back once when Varys has a note for it", async () => {
      const { client, calls } = fakeClient();
      const timeouts: (number | undefined)[] = [];
      const handing: ControlClient = {
        ...client,
        async status(request, timeoutMs) {
          calls.push(["status", request]);
          timeouts.push(timeoutMs);
          return "Varys: the user didn't see this turn end.";
        },
      };
      const stop = (active: boolean) =>
        JSON.stringify({
          hook_event_name: "Stop",
          session_id: "s1",
          cwd: "/a",
          stop_hook_active: active,
          last_assistant_message: "Merged it.",
        });
      const first = await exec(["notify", "--source", "claude-code"], {
        client: handing,
        stdin: stop(false),
      });
      expect(JSON.parse(first.out)).toEqual({
        hookSpecificOutput: {
          hookEventName: "Stop",
          additionalContext: "Varys: the user didn't see this turn end.",
        },
      });
      expect(calls.at(-1)?.[1]).toMatchObject({ handsBack: true });
      expect(calls.at(-1)?.[1]).not.toHaveProperty("handedBack");
      // The hook waits a few seconds for Varys, more than for any other report.
      expect(timeouts.at(-1)).toBe(4000);
      // The turn that went on ends: never handed back twice in a row.
      const second = await exec(["notify", "--source", "claude-code"], {
        client: handing,
        stdin: stop(true),
      });
      expect(second.out).toBe("{}");
      expect(calls.at(-1)?.[1]).toMatchObject({ handsBack: true, handedBack: true });
      // Another agent's hook isn't handed anything back.
      const codex = await exec(["notify", "--source", "codex"], {
        client: handing,
        stdin: stop(false),
      });
      expect(codex.out).toBe("{}");
      expect(calls.at(-1)?.[1]).not.toHaveProperty("handsBack");
    });

    it("reads Gemini CLI's hooks in Claude Code's words", async () => {
      const { client, calls } = fakeClient();
      const result = await exec(["notify", "--source", "gemini"], {
        client,
        stdin: JSON.stringify({
          hook_event_name: "AfterAgent",
          session_id: "g1",
          cwd: "/home/alex/app",
          prompt: "Run the tests",
          prompt_response: "All 12 tests pass.",
        }),
      });
      expect(result.out).toBe("{}");
      expect(calls).toEqual([
        [
          "status",
          expect.objectContaining({
            event: "Stop",
            sessionId: "g1",
            folder: "/home/alex/app",
            state: "waiting",
            reply: "All 12 tests pass.",
          }),
        ],
      ]);
    });

    it("tells a session that takes messages that `when` messages it later", async () => {
      const { client } = fakeClient();
      const started = await exec(["notify", "--source", "claude-code"], {
        client,
        env: { CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/claude-inbox.sock" },
        stdin: JSON.stringify({ hook_event_name: "SessionStart", session_id: "s2", cwd: "/a" }),
      });
      expect(JSON.parse(started.out).hookSpecificOutput.additionalContext).toBe(varysNote(true));
      expect(varysNote(true)).toContain("then messages this session so you can carry on");
    });

    it("tells a new Cursor chat about Varys in Cursor's own words", async () => {
      const { client } = fakeClient();
      const started = await exec(["notify", "--source", "cursor"], {
        client,
        stdin: JSON.stringify({
          hook_event_name: "sessionStart",
          conversation_id: "c1",
          workspace_roots: ["/home/alex/app"],
        }),
      });
      expect(JSON.parse(started.out)).toEqual({ additional_context: varysNote(false) });
    });

    it("only updates the agent list when a session starts or finishes, and ends it on exit", async () => {
      const { client, calls } = fakeClient();
      const started = await exec(["notify", "--source", "claude-code"], {
        client,
        stdin: JSON.stringify({
          hook_event_name: "SessionStart",
          source: "startup",
          session_id: "s1",
          cwd: "/home/alex/app",
        }),
      });
      // Varys is running, so the new session hears that it can reach the user out loud. This
      // Claude Code has no inbox to message later, so `when` only says a line.
      expect(JSON.parse(started.out)).toEqual({
        hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: varysNote(false) },
      });
      expect(varysNote(false)).toContain("then says the line you give it");
      expect((await exec(["notify", "--source", "claude-code"], { client, stdin: stop })).out).toBe(
        "{}",
      );
      await exec(["notify", "--source", "claude-code"], {
        client,
        stdin: JSON.stringify({ hook_event_name: "SessionEnd", session_id: "s1" }),
      });
      expect(calls).toEqual([
        [
          "status",
          {
            end: false,
            event: "SessionStart",
            sessionId: "s1",
            folder: "/home/alex/app",
            state: "idle",
            harnessPid: 4242,
            harness: "claude-code",
          },
        ],
        [
          "status",
          {
            end: false,
            event: "Stop",
            state: "waiting",
            note: "All done.",
            reply: "All done.",
            harnessPid: 4242,
            harness: "claude-code",
          },
        ],
        ["checkOut", { end: true, event: "SessionEnd", sessionId: "s1", harnessPid: 4242 }],
      ]);
    });

    it("accepts the payload as an argument", async () => {
      const { client, calls } = fakeClient();
      const payload = JSON.stringify({ type: "agent-turn-complete" });
      // Codex's inbox is its thread id, so a socket in the environment isn't its own.
      await exec(["notify", "--source", "codex", payload], {
        client,
        env: { CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/other.sock" },
      });
      expect(calls).toEqual([
        ["notify", { source: "codex", message: "Codex finished." }],
        [
          "status",
          {
            end: false,
            event: "agent-turn-complete",
            state: "waiting",
            harnessPid: 4242,
            harness: "codex",
          },
        ],
      ]);
    });

    it("gives a Codex session's thread id as its inbox", async () => {
      const { client, calls } = fakeClient();
      const thread = "019a4f2e-7c1b-7d3e-9a10-2b3c4d5e6f70";
      await exec(["notify", "--source", "codex"], {
        client,
        stdin: JSON.stringify({
          hook_event_name: "Stop",
          session_id: thread,
          cwd: "/home/alex/app",
        }),
      });
      expect(calls).toContainEqual([
        "status",
        expect.objectContaining({ sessionId: thread, harness: "codex", socket: thread }),
      ]);
    });

    it("adds nothing to a starting session when Varys isn't running", async () => {
      const result = await exec(["notify", "--source", "claude-code"], {
        client: fakeClient({ failWith: new NotRunningError() }).client,
        stdin: JSON.stringify({ hook_event_name: "SessionStart", session_id: "s1", cwd: "/a" }),
      });
      expect(result).toEqual({ code: 0, out: "{}", err: "" });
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

  describe("approve", () => {
    const request = JSON.stringify({
      hook_event_name: "PermissionRequest",
      session_id: "s1",
      cwd: "/home/alex/backend",
      transcript_path: "/home/alex/.claude/projects/backend/s1.jsonl",
      tool_name: "Bash",
      tool_input: { command: "git push", description: "Push the branch to GitHub" },
    });
    const allow = {
      hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } },
    };
    const notYet = async () => new Promise<void>(() => {});

    it("asks Varys and answers the prompt with what the user said", async () => {
      const { client, calls } = fakeClient();
      const result = await exec(["approve"], { client, stdin: request, answered: notYet });
      expect(result.code).toBe(0);
      expect(JSON.parse(result.out)).toEqual(allow);
      expect(calls).toEqual([
        [
          "approve",
          {
            toolName: "Bash",
            toolInput: { command: "git push", description: "Push the branch to GitHub" },
            sessionId: "s1",
            folder: "/home/alex/backend",
            // Found in the whole command, which Varys may get cut short.
            programs: ["git push"],
          },
        ],
      ]);
    });

    // Windows has no /tmp.
    it.skipIf(process.platform === "win32")(
      "allows removing a scratch file in the temp folder without asking",
      async () => {
        const { client, calls } = fakeClient({ approval: "deny" });
        const scratch = JSON.stringify({
          ...JSON.parse(request),
          tool_input: { command: "rm -f /tmp/varys-shot.png" },
        });
        const result = await exec(["approve"], { client, stdin: scratch, answered: notYet });
        expect(JSON.parse(result.out)).toEqual(allow);
        expect(calls).toEqual([]);
      },
    );

    it("denies on a no", async () => {
      const { client } = fakeClient({ approval: "deny" });
      const result = await exec(["approve"], { client, stdin: request, answered: notYet });
      expect(JSON.parse(result.out)).toMatchObject({
        hookSpecificOutput: { decision: { behavior: "deny" } },
      });
    });

    it("passes the id of a run Varys started, so Varys knows which run asks", async () => {
      const { client, calls } = fakeClient();
      await exec(["approve"], {
        client,
        stdin: request,
        env: { VARYS_RUN: "run-1" },
        answered: notYet,
      });
      expect(calls[0]?.[1]).toMatchObject({ run: "run-1" });
    });

    it("says no, and why, when an unclear answer comes in a run Varys started", async () => {
      const { client } = fakeClient({ approval: "unclear" });
      const result = await exec(["approve"], {
        client,
        stdin: request,
        env: { VARYS_RUN: "run-1" },
        answered: notYet,
      });
      expect(JSON.parse(result.out)).toMatchObject({
        hookSpecificOutput: {
          decision: {
            behavior: "deny",
            message: expect.stringContaining("didn't give a clear yes out loud"),
          },
        },
      });
    });

    it("leaves the prompt on screen when the user answers there first", async () => {
      const { client } = fakeClient({ approval: "never" });
      const result = await exec(["approve"], {
        client,
        stdin: request,
        answered: async () => {},
      });
      expect(result).toEqual({ code: 0, out: "{}", err: "" });
    });

    it.each([
      ["nobody answered clearly", { client: fakeClient({ approval: "unclear" }).client }],
      ["Varys isn't running", { client: fakeClient({ failWith: new NotRunningError() }).client }],
      ["the payload is garbage", { stdin: "{not json" }],
      ["there is no payload", { stdin: "" }],
    ])("leaves the prompt on screen when %s", async (_label, options) => {
      const result = await exec(["approve"], { stdin: request, answered: notYet, ...options });
      expect(result).toEqual({ code: 0, out: "{}", err: "" });
    });

    it("leaves the prompt on screen, and says why, when Varys turns the request away", async () => {
      const { client } = fakeClient({ failWith: new ControlError("toolName is required", 400) });
      const result = await exec(["approve"], { client, stdin: request, answered: notYet });
      expect(result).toEqual({ code: 0, out: "{}", err: "varys approve: toolName is required" });
    });

    it("leaves the prompt on screen quietly when the request is too large to ask about", async () => {
      const tooLarge = new ControlError("request body is too large", 413);
      const { client } = fakeClient({ failWith: tooLarge });
      const result = await exec(["approve"], { client, stdin: request, answered: notYet });
      expect(result).toEqual({ code: 0, out: "{}", err: "" });
    });

    it("asks about a change to a big file with its start and a digest, not the whole file", async () => {
      const { client, calls } = fakeClient();
      const content = "const x = 1;\n".repeat(1600);
      const write = JSON.stringify({
        ...JSON.parse(request),
        tool_name: "Write",
        tool_input: { file_path: "/home/alex/backend/big.ts", content },
      });
      const result = await exec(["approve"], { client, stdin: write, answered: notYet });
      expect(JSON.parse(result.out)).toEqual(allow);
      const sent = calls[0]?.[1] as { toolInput: { file_path: string; content: string } };
      expect(sent.toolInput.file_path).toBe("/home/alex/backend/big.ts");
      expect(sent.toolInput.content).toMatch(/^const x = 1;\n.*… \(20800 characters, sha256 /s);
      expect(JSON.stringify(sent).length).toBeLessThan(1000);
    });

    describe("as Codex's PermissionRequest hook", () => {
      // As Codex 0.175 sends it for a command that asks to leave the sandbox.
      const codexRequest = JSON.stringify({
        session_id: "019b-thread",
        turn_id: "019b-turn",
        transcript_path: null,
        cwd: "/home/alex/backend",
        hook_event_name: "PermissionRequest",
        model: "gpt-5.5",
        permission_mode: "default",
        tool_name: "Bash",
        tool_input: {
          command: "rm -rf build",
          description: "Do you want to delete the old build folder?",
        },
      });
      const codex = ["approve", "--source", "codex"];

      it("asks out loud as Codex and answers in the shape Codex reads", async () => {
        const { client, calls } = fakeClient();
        const answered = vi.fn(notYet);
        const result = await exec(codex, { client, stdin: codexRequest, answered });
        expect(JSON.parse(result.out)).toEqual(allow);
        expect(calls).toEqual([
          [
            "approve",
            {
              toolName: "Bash",
              // Codex's question to the user, said as what it wants to do.
              toolInput: { command: "rm -rf build", description: "delete the old build folder" },
              sessionId: "019b-thread",
              folder: "/home/alex/backend",
              programs: ["rm"],
              harness: "codex",
            },
          ],
        ]);
        // Codex shows its own question only once the hook is done.
        expect(answered).not.toHaveBeenCalled();
      });

      it("denies with a message Codex gives the model on a no", async () => {
        const { client } = fakeClient({ approval: "deny" });
        const result = await exec(codex, { client, stdin: codexRequest, answered: notYet });
        expect(JSON.parse(result.out)).toMatchObject({
          hookSpecificOutput: {
            hookEventName: "PermissionRequest",
            decision: { behavior: "deny", message: expect.stringContaining("said no out loud") },
          },
        });
      });

      it("leaves the question to Codex's own prompt without a clear answer", async () => {
        const { client } = fakeClient({ approval: "unclear" });
        const result = await exec(codex, { client, stdin: codexRequest, answered: notYet });
        expect(result).toEqual({ code: 0, out: "{}", err: "" });
      });

      it("leaves the question to Codex's own prompt when its window is in front", async () => {
        const { client, calls } = fakeClient();
        const inFront = vi.fn(async () => true);
        const result = await exec(codex, {
          client,
          stdin: codexRequest,
          inFront,
          answered: notYet,
        });
        expect(result.out).toBe("{}");
        expect(calls).toEqual([]);
        expect(inFront).toHaveBeenCalledWith(process.ppid);
      });

      it("leaves a run Varys started to Codex's own reviewer", async () => {
        const { client, calls } = fakeClient();
        const result = await exec(codex, {
          client,
          stdin: codexRequest,
          env: { VARYS_RUN: "run-1" },
          answered: notYet,
        });
        expect(result.out).toBe("{}");
        expect(calls).toEqual([]);
      });

      it("reads an MCP call with no arguments", async () => {
        const { client, calls } = fakeClient();
        const mcp = JSON.stringify({
          ...JSON.parse(codexRequest),
          tool_name: "mcp__mail__send_draft",
          tool_input: null,
        });
        await exec(codex, { client, stdin: mcp, answered: notYet });
        expect(calls[0]?.[1]).toMatchObject({ toolName: "mcp__mail__send_draft", toolInput: {} });
      });
    });

    describe("as the PreToolUse hook of a Codex run Varys started", () => {
      const toolCall = (tool_name: string, tool_input: unknown) =>
        JSON.stringify({
          session_id: "019b-thread",
          turn_id: "019b-turn",
          transcript_path: null,
          cwd: "/home/alex/backend",
          hook_event_name: "PreToolUse",
          model: "gpt-5.5",
          permission_mode: "default",
          tool_name,
          tool_input,
          tool_use_id: "call_1",
        });
      const codex = ["approve", "--source", "codex"];
      const inRun = { env: { VARYS_RUN: "run-1" }, answered: notYet };

      it("asks out loud before an ask-first step, and lets it go on after a yes", async () => {
        const { client, calls } = fakeClient();
        const stdin = toolCall("Bash", { command: "git push origin main" });
        const result = await exec(codex, { client, stdin, ...inRun });
        expect(result).toEqual({ code: 0, out: "{}", err: "" });
        expect(calls).toEqual([
          [
            "approve",
            {
              toolName: "Bash",
              toolInput: { command: "git push origin main" },
              sessionId: "019b-thread",
              folder: "/home/alex/backend",
              programs: ["git push"],
              run: "run-1",
              harness: "codex",
            },
          ],
        ]);
      });

      it.each([
        ["no", "deny", "The user said no out loud"],
        ["no clear answer", "unclear", "didn't give a clear yes"],
      ] as const)("stops the step on %s, telling Codex why", async (_label, approval, why) => {
        const { client } = fakeClient({ approval });
        const stdin = toolCall("mcp__mail__send_draft", { to: "Contact One" });
        const result = await exec(codex, { client, stdin, ...inRun });
        expect(JSON.parse(result.out)).toEqual({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: expect.stringContaining(why),
          },
        });
      });

      it("stops the step when Varys can't be asked", async () => {
        const { client } = fakeClient({ failWith: new NotRunningError() });
        const stdin = toolCall("Bash", { command: "rm -rf build" });
        const result = await exec(codex, { client, stdin, ...inRun });
        expect(JSON.parse(result.out)).toMatchObject({
          hookSpecificOutput: { permissionDecision: "deny" },
        });
      });

      it.each([
        ["a step no rule names", toolCall("Bash", { command: "ls -la" }), inRun],
        ["one of Varys's own tools", toolCall("mcp__varys__say", { text: "hi" }), inRun],
        ["a session of the user's", toolCall("Bash", { command: "rm -rf build" }), {}],
      ])("goes on without asking for %s", async (_label, stdin, options) => {
        const { client, calls } = fakeClient({ approval: "deny" });
        const result = await exec(codex, { client, stdin, answered: notYet, ...options });
        expect(result.out).toBe("{}");
        expect(calls).toEqual([]);
      });
    });

    describe("for a step auto mode stopped", () => {
      const send = {
        command: 'osascript -e \'tell application "Messages" to send "hi" to buddy "+15550100"\'',
        description: "Send hi to Contact One",
      };
      const denied = JSON.stringify({
        hook_event_name: "PermissionDenied",
        session_id: "s1",
        cwd: "/home/alex/Varys",
        transcript_path: "/home/alex/.claude/projects/varys/s1.jsonl",
        permission_mode: "auto",
        tool_name: "Bash",
        tool_input: send,
        tool_use_id: "toolu_1",
        reason: "[Real-World Transactions]",
      });

      it("asks out loud and, on a yes, lets Claude try it again", async () => {
        const { client, calls } = fakeClient();
        const result = await exec(["approve"], { client, stdin: denied, answered: notYet });
        expect(JSON.parse(result.out)).toEqual({
          hookSpecificOutput: { hookEventName: "PermissionDenied", retry: true },
        });
        expect(calls).toEqual([
          [
            "approve",
            {
              toolName: "Bash",
              toolInput: send,
              sessionId: "s1",
              stopped: "[Real-World Transactions]",
              folder: "/home/alex/Varys",
            },
          ],
        ]);
      });

      it.each(["deny", "unclear"] as const)("leaves it stopped on %s", async (approval) => {
        const { client } = fakeClient({ approval });
        const result = await exec(["approve"], { client, stdin: denied, answered: notYet });
        expect(result).toEqual({ code: 0, out: "{}", err: "" });
      });

      it("doesn't ask when auto mode couldn't judge it, since a retry wouldn't count", async () => {
        const { client, calls } = fakeClient();
        const unjudged = JSON.stringify({
          ...JSON.parse(denied),
          reason:
            "Auto mode could not evaluate this action and is blocking it for safety — run with --debug for details",
        });
        const result = await exec(["approve"], { client, stdin: unjudged, answered: notYet });
        expect(result.out).toBe("{}");
        expect(calls).toEqual([]);
      });

      it("leaves it stopped when Varys isn't running", async () => {
        const { client } = fakeClient({ failWith: new NotRunningError() });
        const result = await exec(["approve"], { client, stdin: denied, answered: notYet });
        expect(result).toEqual({ code: 0, out: "{}", err: "" });
      });
    });
  });

  describe("allowed", () => {
    const call = JSON.stringify({
      hook_event_name: "PreToolUse",
      session_id: "s1",
      cwd: "/home/alex/Varys",
      tool_name: "Bash",
      tool_input: { command: "osascript send.scpt" },
      tool_use_id: "toolu_2",
    });

    it("lets the retry of a stopped step the user allowed out loud run", async () => {
      const { client, calls } = fakeClient({ retry: true });
      const result = await exec(["allowed"], { client, stdin: call });
      expect(JSON.parse(result.out)).toEqual({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          permissionDecisionReason: expect.stringContaining("allowed this out loud"),
        },
      });
      expect(calls).toEqual([
        [
          "allowed",
          { sessionId: "s1", toolName: "Bash", toolInput: { command: "osascript send.scpt" } },
        ],
      ]);
    });

    it.each([
      ["any other call", { client: fakeClient().client }],
      ["the payload is garbage", { stdin: "{not json" }],
      ["there is no payload", { stdin: "" }],
    ])("leaves %s to the session's own checks", async (_label, options) => {
      const result = await exec(["allowed"], { stdin: call, ...options });
      expect(result).toEqual({ code: 0, out: "{}", err: "" });
    });

    it("sends a big call as the same start and digest its stopped step was sent with", async () => {
      const { client, calls } = fakeClient({ retry: true });
      const content = "const x = 1;\n".repeat(1600);
      const big = JSON.stringify({
        ...JSON.parse(call),
        tool_name: "Write",
        tool_input: { file_path: "/home/alex/Varys/big.ts", content },
      });
      await exec(["allowed"], { client, stdin: big });
      expect(calls).toEqual([
        [
          "allowed",
          {
            sessionId: "s1",
            toolName: "Write",
            toolInput: compactToolInput({ file_path: "/home/alex/Varys/big.ts", content }),
          },
        ],
      ]);
    });

    it("says why when Varys turns the request away", async () => {
      const { client } = fakeClient({ failWith: new ControlError("toolName is required", 400) });
      const result = await exec(["allowed"], { client, stdin: call });
      expect(result).toEqual({ code: 0, out: "{}", err: "varys allowed: toolName is required" });
    });

    it("lets the session decide quietly when the call is too large to have been asked about", async () => {
      const tooLarge = new ControlError("request body is too large", 413);
      const result = await exec(["allowed"], {
        client: fakeClient({ failWith: tooLarge }).client,
        stdin: call,
      });
      expect(result).toEqual({ code: 0, out: "{}", err: "" });
    });

    it.each(["mcp__plugin_varys_varys__say", "mcp__varys__look"])(
      "lets Varys's own tool %s run without asking, even with Varys stopped",
      async (tool) => {
        const { client, calls } = fakeClient({ failWith: new NotRunningError() });
        const stdin = JSON.stringify({ ...JSON.parse(call), tool_name: tool, tool_input: {} });
        const result = await exec(["allowed", "--varys-tools"], { client, stdin });
        expect(JSON.parse(result.out)).toEqual({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "allow",
            permissionDecisionReason: "Varys's own tools never need asking.",
          },
        });
        expect(calls).toEqual([]);
      },
    );

    it("leaves Varys's own tools to the grants of a run Varys started", async () => {
      const { client, calls } = fakeClient();
      const stdin = JSON.stringify({ ...JSON.parse(call), tool_name: "mcp__varys__screen" });
      const env = { VARYS_RUN: "run-1" };
      const result = await exec(["allowed", "--varys-tools"], { client, stdin, env });
      expect(result).toEqual({ code: 0, out: "{}", err: "" });
      expect(calls).toEqual([]);
    });

    it("leaves any other tool to the session's own checks with --varys-tools", async () => {
      const { client, calls } = fakeClient({ retry: true });
      const result = await exec(["allowed", "--varys-tools"], { client, stdin: call });
      expect(result).toEqual({ code: 0, out: "{}", err: "" });
      expect(calls).toEqual([]);
    });

    it("clears the file a stopped Varys left behind", async () => {
      const file = join(home, retryFileName);
      await writeFile(file, "");
      const { client } = fakeClient({ failWith: new NotRunningError() });
      const result = await exec(["allowed"], { client, stdin: call });
      expect(result).toEqual({ code: 0, out: "{}", err: "" });
      await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  describe("agents", () => {
    it("lists the open sessions and what each is doing", async () => {
      const result = await exec(["agents"]);
      expect(result).toMatchObject({
        code: 0,
        out: "app: working, Fix the zap.\nsite (can't take messages)",
      });
    });

    it("lists every session from the last hours, ended ones too", async () => {
      const { client, calls } = fakeClient();
      const result = await exec(["agents", "--hours", "5"], { client });
      expect(result.out.split("\n").at(-1)).toBe("api: ended (can't take messages)");
      expect(calls).toEqual([["agents", { withinMs: 18_000_000 }]]);
      expect((await exec(["agents", "--hours", "soon"], { client })).code).toBe(2);
    });

    it("renames a session", async () => {
      const { client, calls } = fakeClient();
      expect(await exec(["agents", "rename", "app", "Zapper"], { client })).toMatchObject({
        code: 0,
        out: "Renamed Claude in app to Zapper.",
      });
      expect(calls).toEqual([["rename", "app", "Zapper"]]);
      expect((await exec(["agents", "rename", "nobody", "X"], { client })).code).toBe(1);
      expect((await exec(["agents", "rename", "app"], { client })).code).toBe(2);
    });
  });

  describe("when", () => {
    it("asks Varys to wait for an event and say a line", async () => {
      const { client, calls } = fakeClient();
      const result = await exec(
        ["when", "doorbell", "--say", "Someone's at the door.", "--within", "2h"],
        { client },
      );
      expect(result.code).toBe(0);
      expect(result.out).toMatch(/^Waiting for doorbell until \d\d:\d\d\./);
      expect(calls).toEqual([
        [
          "when",
          { event: "doorbell", say: "Someone's at the door.", withinMs: 7_200_000, by: "a script" },
        ],
      ]);
    });

    it("leaves Varys something to do then, unless a run granted less than the user's tools asks", async () => {
      const { client, calls } = fakeClient();
      const act = ["when", "doorbell", "--action", "Text Anna that the door is open."];
      expect((await exec(act, { client })).code).toBe(0);
      expect(
        (await exec(act, { client, env: { VARYS_RUN: "run-1", VARYS_USER_TOOLS: "1" } })).code,
      ).toBe(0);
      const narrow = await exec(act, { client, env: { VARYS_RUN: "run-2" } });
      expect(narrow.code).toBe(1);
      expect(narrow.err).toContain("Leave out --action");
      expect(calls).toEqual([
        ["when", { event: "doorbell", action: "Text Anna that the door is open.", by: "a script" }],
        ["when", { event: "doorbell", action: "Text Anna that the door is open.", by: "a script" }],
      ]);
    });

    it("asks Varys to ask the user now whether the action's message may go out then", async () => {
      const { client, calls } = fakeClient();
      const act = ["when", "anna_arrived", "--action", "Text Anna that the door is open."];
      const to = ["--send-to", "Anna Example <anna@example.com>", "--send-to", "+46 70 123 45 67"];
      const result = await exec([...act, "--send-ok", ...to], { client });
      expect(result.code).toBe(0);
      // The fake Varys gave no yes.
      expect(result.out).toContain("Without a yes, its message is asked about when it happens.");
      expect(calls).toEqual([
        [
          "when",
          {
            event: "anna_arrived",
            action: "Text Anna that the door is open.",
            sendOk: true,
            sendTo: ["Anna Example <anna@example.com>", "+46 70 123 45 67"],
            by: "a script",
          },
        ],
      ]);
      const noAction = await exec(["when", "doorbell", "--say", "hi", "--send-ok"], { client });
      expect(noAction).toMatchObject({
        code: 2,
        err: "--send-ok goes with an --action: the one that sends the message.",
      });
      expect((await exec([...act, "--send-ok"], { client })).err).toContain(
        "With --send-ok, give --send-to: who the message goes to",
      );
      // Measured as Varys keeps it, trimmed.
      const long = `  ${"a".repeat(300)}  `;
      const sendOk = ["--send-ok", ...to];
      expect((await exec([...act.slice(0, 2), "--action", long, ...sendOk], { client })).code).toBe(
        0,
      );
      expect(
        (await exec([...act.slice(0, 2), "--action", `${long}a`, ...sendOk], { client })).err,
      ).toContain(
        "With --send-ok, keep the --action to a sentence or two (at most 300 characters)",
      );
      expect(calls).toHaveLength(2);
    });

    it("waits to see something described in words, named from its words", async () => {
      const { client, calls } = fakeClient();
      const result = await exec(
        ["when", "--see", "a package by the front door", "--say", "Your package is here."],
        { client },
      );
      expect(result.code).toBe(0);
      expect(result.out).toMatch(/^Waiting for seen_package_by_front_door until \d\d:\d\d\./);
      await exec(["when", "--cancel", "--see", "a package by the front door"], { client });
      expect(calls).toEqual([
        [
          "when",
          {
            event: "seen_package_by_front_door",
            see: "a package by the front door",
            say: "Your package is here.",
            by: "a script",
          },
        ],
        ["cancelWhen", "seen_package_by_front_door"],
      ]);
    });

    it("lists what Varys waits for", async () => {
      const { client } = fakeClient();
      const result = await exec(["when"], { client });
      expect(result.out).toMatch(
        /^doorbell: for Claude, says "Someone's at the door.", until \d\d:\d\d$/m,
      );
      expect(result.out).toContain("varys when --cancel <event>");
    });

    it("stops waiting for an event", async () => {
      const { client, calls } = fakeClient();
      expect((await exec(["when", "--cancel", "doorbell"], { client })).out).toBe(
        "Stopped waiting for doorbell.",
      );
      expect((await exec(["when", "--cancel", "knock"], { client })).out).toBe(
        "Varys wasn't waiting for knock.",
      );
      expect((await exec(["when", "--cancel"], { client })).code).toBe(2);
      expect(calls).toEqual([
        ["cancelWhen", "doorbell"],
        ["cancelWhen", "knock"],
      ]);
    });

    it("refuses a bad event, a missing line or too long a wait", async () => {
      const { client, calls } = fakeClient();
      expect((await exec(["when", "Door Bell", "--say", "hi"], { client })).code).toBe(2);
      expect((await exec(["when", "doorbell"], { client })).code).toBe(2);
      expect(
        (await exec(["when", "doorbell", "--say", "hi", "--within", "2d"], { client })).code,
      ).toBe(2);
      expect(calls).toEqual([]);
    });
  });

  describe("check", () => {
    it("reports valid routines", async () => {
      await writeFile(join(home, "walk-in.md"), "---\non: person_entered\n---\nGreet me.\n");
      const result = await exec(["check", home]);
      expect(result).toMatchObject({ code: 0, out: "1 routine OK." });
    });

    it("lists the custom events routines wait for", async () => {
      await writeFile(join(home, "lights.md"), "---\non: lights_on\n---\nSay hi.\n");
      await writeFile(join(home, "build.md"), "---\non: build_failed\n---\nTell me.\n");
      const result = await exec(["check", home]);
      expect(result).toMatchObject({
        code: 0,
        out: "2 routines OK.\nCustom events: build_failed, lights_on",
      });
    });

    it("lists the sounds routines wait for apart from other events", async () => {
      await writeFile(join(home, "door.md"), "---\non: doorbell\n---\nWho is it?\n");
      await writeFile(join(home, "build.md"), "---\non: build_failed\n---\nTell me.\n");
      const result = await exec(["check", home]);
      expect(result).toMatchObject({
        code: 0,
        out: "2 routines OK.\nSounds Varys listens for: doorbell\nCustom events: build_failed",
      });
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

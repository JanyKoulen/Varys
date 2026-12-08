import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defined } from "../../src/core/defined.js";
import {
  keepCastSpeaker,
  loadConfig,
  parseAppConfig,
  readConfigFile,
  saveDefaultAgent,
  saveLeftOutAgents,
  savePlaceChoice,
  saveSpeakerOwners,
  saveSpokenApprovals,
  saveUserName,
  saveVoicePick,
} from "../../src/setup/config.js";
import { ConfigError } from "../../src/setup/config-error.js";
import { pickedKeys } from "../../src/voice/config.js";

describe("places in config.json", () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "varys-config-"));
    file = join(dir, "config.json");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("has one place with every device by default", () => {
    expect(parseAppConfig({}).places).toEqual({ home: { devices: "all", folders: "all" } });
  });

  it("takes several places with their own devices and folders", () => {
    const places = parseAppConfig({
      places: {
        desk: { folders: ["~/code"], microphone: "This computer" },
        garage: { devices: ["Garage webcam", "Old iPhone"], speaker: "Old iPhone" },
      },
    }).places;
    expect(places.desk).toEqual({
      devices: "all",
      folders: ["~/code"],
      microphone: "This computer",
    });
    expect(places.garage?.devices).toEqual(["Garage webcam", "Old iPhone"]);
  });

  it.each([
    ["no places", { places: {} }],
    ["a bad name", { places: { "My Garage": {} } }],
  ])("rejects %s", (_label, raw) => {
    expect(() => parseAppConfig(raw)).toThrow(ConfigError);
  });

  it("keeps a pick, and leaves the rest of the file as it is", async () => {
    await writeFile(
      file,
      JSON.stringify(
        { openai: { apiKey: "" }, places: { home: { devices: "all", speaker: "kitchen" } } },
        null,
        2,
      ),
    );
    await savePlaceChoice(file, "home", "camera", "Sam's iPhone");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
      openai: { apiKey: "" },
      places: {
        home: { devices: "all", folders: "all", camera: "Sam's iPhone", speaker: "kitchen" },
      },
    });
    await savePlaceChoice(file, "home", "speaker", undefined);
    expect(JSON.parse(await readFile(file, "utf8")).places).toEqual({
      home: { devices: "all", folders: "all", camera: "Sam's iPhone" },
    });
  });

  it("keeps a Cast speaker by its Cast id, in its entry and in the places that named it", async () => {
    await writeFile(
      file,
      JSON.stringify({
        castSpeakers: [{ name: "TV speaker" }, { name: "Den", address: "192.168.1.30" }],
        sharedSpeakers: ["TV speaker"],
        personalSpeakers: ["Den"],
        places: {
          home: { devices: "all", folders: "all", speaker: "tv speaker" },
          garage: {
            devices: ["TV speaker", "Garage phone"],
            folders: "all",
            camera: "Garage phone",
          },
        },
      }),
    );
    const news = {
      id: "0f1e2d",
      name: "TV speaker",
      deviceId: "cast-0f1e2d",
      listed: true,
      before: { name: "TV speaker", deviceId: "cast-tv-speaker" },
    };
    await keepCastSpeaker(file, news);
    const kept = JSON.parse(await readFile(file, "utf8"));
    expect(kept).toEqual({
      castSpeakers: [
        { name: "TV speaker", id: "0f1e2d" },
        { name: "Den", address: "192.168.1.30" },
      ],
      sharedSpeakers: ["cast-0f1e2d"],
      personalSpeakers: ["Den"],
      places: {
        home: { devices: "all", folders: "all", speaker: "cast-0f1e2d" },
        garage: {
          devices: ["cast-0f1e2d", "Garage phone"],
          folders: "all",
          camera: "Garage phone",
        },
      },
    });
    // Renamed in the Google Home app: its entry follows, and nothing else changes.
    await keepCastSpeaker(file, {
      ...news,
      name: "Hall Mini",
      before: { name: "TV speaker", deviceId: "cast-0f1e2d" },
    });
    const renamed = JSON.parse(await readFile(file, "utf8"));
    expect(renamed.castSpeakers[0]).toEqual({ name: "Hall Mini", id: "0f1e2d" });
    expect(renamed.places).toEqual(kept.places);
    expect(parseAppConfig(renamed).castSpeakers[0]).toEqual({ name: "Hall Mini", id: "0f1e2d" });
  });

  it("keeps which speakers are shared, leaving out an empty list", async () => {
    await writeFile(file, JSON.stringify({ sharedSpeakers: ["Den"], personalSpeakers: ["TV"] }));
    await saveSpeakerOwners(file, { shared: ["Den", "Hall"], personal: [] });
    const kept = JSON.parse(await readFile(file, "utf8"));
    expect(kept).toEqual({ sharedSpeakers: ["Den", "Hall"] });
    expect(parseAppConfig(kept).speakerOwners).toEqual({ shared: ["Den", "Hall"], personal: [] });
  });

  it("keeps the id, and then the new address, of a speaker config.json gives by address", async () => {
    await writeFile(
      file,
      JSON.stringify({
        castSpeakers: [{ name: "Den", address: "192.168.1.30" }],
        places: { home: { devices: "all", folders: "all", speaker: "Den" } },
      }),
    );
    const news = {
      id: "abc",
      name: "Den",
      deviceId: "cast-abc",
      listed: true,
      address: "192.168.1.30",
      before: { name: "Den", deviceId: "cast-den", address: "192.168.1.30" },
    };
    await keepCastSpeaker(file, news);
    await keepCastSpeaker(file, {
      ...news,
      address: "192.168.1.31",
      before: { name: "Den", deviceId: "cast-abc", address: "192.168.1.30" },
    });
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
      castSpeakers: [{ name: "Den", address: "192.168.1.31", id: "abc" }],
      places: { home: { devices: "all", folders: "all", speaker: "cast-abc" } },
    });
  });

  it("leaves config.json alone when it already keeps the speaker by its id", async () => {
    const text = `${JSON.stringify({ castSpeakers: [{ name: "Mini", id: "0f1e2d" }] }, null, 4)}\n`;
    await writeFile(file, text);
    await keepCastSpeaker(file, {
      id: "0f1e2d",
      name: "Mini",
      deviceId: "cast-0f1e2d",
      listed: true,
      before: { name: "Mini", deviceId: "cast-0f1e2d" },
    });
    expect(await readFile(file, "utf8")).toBe(text);
  });

  it("keeps the id of a speaker only found where a place picked it by name", async () => {
    await writeFile(
      file,
      JSON.stringify({ places: { home: { devices: "all", folders: "all", speaker: "Kitchen" } } }),
    );
    await keepCastSpeaker(file, {
      id: "aa11",
      name: "Kitchen",
      deviceId: "cast-aa11",
      listed: false,
      before: { name: "Kitchen", deviceId: "cast-aa11" },
    });
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
      places: { home: { devices: "all", folders: "all", speaker: "cast-aa11" } },
    });
  });

  it("keeps both picks when two are saved at once", async () => {
    await writeFile(file, "{}\n");
    await Promise.all([
      savePlaceChoice(file, "home", "microphone", "phone"),
      savePlaceChoice(file, "home", "camera", "laptop"),
    ]);
    expect(JSON.parse(await readFile(file, "utf8")).places).toEqual({
      home: { devices: "all", folders: "all", microphone: "phone", camera: "laptop" },
    });
  });
});

describe("agents left out in config.json", () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "varys-config-"));
    file = join(dir, "config.json");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("keeps the agents the user left out, and takes the setting out when there are none", async () => {
    await writeFile(file, JSON.stringify({ agent: { default: "codex" } }));
    await saveLeftOutAgents(file, ["cursor", "claude-code"]);
    const saved = await readConfigFile(file);
    expect(saved.agent).toEqual({ default: "codex", leftOut: ["cursor", "claude-code"] });
    expect(parseAppConfig(saved).agent.leftOut).toEqual(["cursor", "claude-code"]);
    await saveLeftOutAgents(file, []);
    expect((await readConfigFile(file)).agent).toEqual({ default: "codex" });
  });

  it("says which agent it doesn't know", () => {
    expect(() => parseAppConfig({ agent: { leftOut: ["vim"] } })).toThrow(/leftOut/);
  });
});

describe("the voice choice in config.json", () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "varys-config-"));
    file = join(dir, "config.json");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("saves how Varys hears and speaks, keeping each provider's own settings", async () => {
    await writeFile(
      file,
      JSON.stringify({
        openai: { apiKey: "" },
        voice: { textToSpeech: { provider: "openai", elevenlabs: { voice: "v1" } } },
      }),
    );
    await saveVoicePick(
      file,
      { speechToText: "parakeet", textToSpeech: "elevenlabs" },
      { elevenlabs: "el-test" },
    );
    const saved = JSON.parse(await readFile(file, "utf8"));
    expect(saved.voice).toEqual({
      textToSpeech: { provider: "elevenlabs", elevenlabs: { voice: "v1" } },
      speechToText: { provider: "parakeet" },
    });
    expect(saved.elevenlabs).toEqual({ apiKey: "el-test" });
    // A key not given stays as it was.
    expect(saved.openai).toEqual({ apiKey: "" });
  });

  it("knows which keys the picked voices need", () => {
    const services = (config: unknown) => pickedKeys(config).map((key) => key.service);
    expect(services({})).toEqual(["openai"]);
    expect(services({ voice: { textToSpeech: { provider: "elevenlabs" } } })).toEqual([
      "elevenlabs",
      "openai",
    ]);
    expect(
      services({
        voice: { textToSpeech: { provider: "elevenlabs" }, speechToText: { provider: "parakeet" } },
      }),
    ).toEqual(["elevenlabs"]);
  });
});

describe("spoken approvals in config.json", () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "varys-config-"));
    file = join(dir, "config.json");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("are on unless turned off, and turning them off keeps the rest of the file", async () => {
    expect(parseAppConfig({}).conversation.spokenApprovals).toBe(true);
    await writeFile(file, JSON.stringify({ conversation: { userName: "Alex" }, macAudio: false }));
    await saveSpokenApprovals(file, false);
    const saved = await readConfigFile(file);
    expect(saved).toEqual({
      conversation: { userName: "Alex", spokenApprovals: false },
      macAudio: false,
    });
    expect(parseAppConfig(saved).conversation.spokenApprovals).toBe(false);
  });

  it("are saved before setup made Varys's folder, making it", async () => {
    const before = join(dir, "never-set-up", "config.json");
    await saveSpokenApprovals(before, false);
    expect(await readConfigFile(before)).toEqual({ conversation: { spokenApprovals: false } });
  });

  it("keeps every setting when several are saved at once", async () => {
    await writeFile(file, "{}\n");
    await Promise.all([
      saveUserName(file, "Sam"),
      saveSpokenApprovals(file, false),
      saveDefaultAgent(file, "codex"),
      saveVoicePick(file, { textToSpeech: "kokoro", speechToText: "parakeet" }),
      savePlaceChoice(file, "home", "camera", "laptop"),
    ]);
    expect(await readConfigFile(file)).toEqual({
      conversation: { userName: "Sam", spokenApprovals: false },
      agent: { default: "codex" },
      voice: { textToSpeech: { provider: "kokoro" }, speechToText: { provider: "parakeet" } },
      places: { home: { devices: "all", folders: "all", camera: "laptop" } },
    });
  });
});

describe("cameras in config.json", () => {
  it("has none by default", () => {
    expect(parseAppConfig({}).addedDevices).toEqual({
      adapters: [],
      cameras: [],
      programs: [],
      satellites: [],
      webcams: [],
    });
  });

  it("takes cameras by address, network or USB", () => {
    const cameras = [
      { name: "Front door", url: "rtsp://admin:pw@192.168.1.20:554/stream2" },
      { name: "Desk", url: "/dev/video0", framesPerSecond: 1 },
      { name: "Garage", url: "http://192.168.1.21/snapshot.jpg" },
      {
        name: "Porch",
        url: "http://ha:8123/api/camera_proxy_stream/camera.porch",
        headers: { Authorization: "Bearer abc" },
      },
      { name: "Gate", url: "rtsp://cam/2", microphone: true },
    ];
    expect(parseAppConfig({ cameras }).addedDevices.cameras).toEqual(cameras);
  });

  it("wants an address, a sensible rate and a name of its own for each", () => {
    for (const cameras of [
      [{ name: "Front door", url: "192.168.1.20" }],
      [{ name: "Front door", url: "-i /etc/passwd" }],
      [{ name: "Front door", url: "rtsp://cam/1", framesPerSecond: 30 }],
      [{ name: "Front door", url: "http://cam/1", headers: { "X-A": "one\r\nX-B: two" } }],
      [{ name: "Front door", url: "http://cam/1", headers: { "Bad name": "x" } }],
      [{ name: "", url: "rtsp://cam/1" }],
      [
        { name: "Front door", url: "rtsp://cam/1" },
        { name: "front-door", url: "rtsp://cam/2" },
      ],
    ]) {
      expect(() => parseAppConfig({ cameras })).toThrow(ConfigError);
    }
  });

  it("says which camera is wrong, and why", () => {
    expect(() =>
      parseAppConfig({
        cameras: [
          { name: "Front door", url: "rtsp://cam/1" },
          { name: "front-door", url: "rtsp://cam/2" },
        ],
      }),
    ).toThrow(/each camera needs a name no other device has[\s\S]*cameras\[1\]\.name/);
    expect(() => parseAppConfig({ cameras: [{ name: "Garage", url: "192.168.1.20" }] })).toThrow(
      /rtsp:\/\/…[\s\S]*cameras\[0\]\.url/,
    );
  });

  it("says what else is wrong in the file too", () => {
    expect(() =>
      parseAppConfig({ cameras: [{ name: "", url: "rtsp://cam/1" }], findSpeakers: "yes" }),
    ).toThrow(/findSpeakers[\s\S]*cameras\[0\]\.name/);
  });
});

describe("programs in config.json", () => {
  it("takes a program as a microphone, speaker or camera", () => {
    const programs = [
      { name: "Kitchen mic", microphone: "arecord -q -r 16000 -c 1 -f S16_LE -t raw" },
      { name: "Echo", speaker: ["paplay", "--raw"], sampleRate: 24_000, echoCancelling: true },
    ];
    expect(parseAppConfig({ programs }).addedDevices.programs).toEqual(programs);
  });

  it("wants a program for something, and a name no camera has", () => {
    expect(() => parseAppConfig({ programs: [{ name: "Mic" }] })).toThrow(
      /microphone, speaker or camera/,
    );
    expect(() =>
      parseAppConfig({
        cameras: [{ name: "Porch", url: "rtsp://cam/1" }],
        programs: [{ name: "porch", microphone: "parec" }],
      }),
    ).toThrow(/each program needs a name no other device has[\s\S]*programs\[0\]\.name/);
  });
});

describe("Cast speakers in config.json", () => {
  it("has none by default, and takes them by name or address", () => {
    expect(parseAppConfig({}).castSpeakers).toEqual([]);
    const castSpeakers = [
      { name: "Living Room speaker" },
      { name: "Kitchen display", address: "192.168.1.30" },
    ];
    expect(parseAppConfig({ castSpeakers }).castSpeakers).toEqual(castSpeakers);
  });

  it("wants a real address and a name of its own for each", () => {
    for (const castSpeakers of [
      [{ name: "Den", address: "den.local; rm -rf" }],
      [{ name: "" }],
      [{ name: "Den" }, { name: "den" }],
    ]) {
      expect(() => parseAppConfig({ castSpeakers })).toThrow(ConfigError);
    }
  });
});

describe("reading config.json", () => {
  let folder: string;

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "varys-config-"));
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  it("reads an object, and nothing yet as an empty one", async () => {
    const path = join(folder, "config.json");
    expect(await readConfigFile(path)).toEqual({});
    await writeFile(path, '{"agent":{"default":"codex"}}');
    expect(await readConfigFile(path)).toEqual({ agent: { default: "codex" } });
  });

  it("reads a file saved with a byte order mark, as some Windows editors save it", async () => {
    const path = join(folder, "config.json");
    await writeFile(path, '﻿{"agent":{"default":"codex"}}\n');
    expect(await readConfigFile(path)).toEqual({ agent: { default: "codex" } });
  });

  it("starts with a setting it doesn't know left out and named, e.g. one an upgrade dropped", async () => {
    const path = join(folder, "config.json");
    await writeFile(
      path,
      JSON.stringify({
        conversation: { quietSeconds: 60, quietSecond: 30 },
        places: { home: { devices: "all", nose: "phone" } },
        castSpeakers: [{ name: "Speaker X", url: "http://example.invalid" }],
        computerAudio: { microphone: "mic", mic: "x" },
        agent: { maxRuns: 5 },
      }),
    );
    const loaded = await loadConfig(path);
    expect(loaded.mistake).toBeUndefined();
    expect(loaded.config.conversation.quietSeconds).toBe(60);
    expect(loaded.config.castSpeakers).toEqual([{ name: "Speaker X" }]);
    expect(loaded.config.computerAudio).toEqual({ microphone: "mic" });
    expect(loaded.ignored.sort()).toEqual([
      "agent.maxRuns",
      "castSpeakers.0.url",
      "computerAudio.mic",
      "conversation.quietSecond",
      "places.home.nose",
    ]);
  });

  it.each([
    ["{bad", /not valid JSON/],
    ["null", /not null/],
    ["[1]", /not a list/],
    ["42", /not a number/],
  ])("refuses %s, which holds no settings", async (text, why) => {
    const path = join(folder, "config.json");
    await writeFile(path, text);
    await expect(readConfigFile(path)).rejects.toThrow(ConfigError);
    await expect(readConfigFile(path)).rejects.toThrow(why);
  });
});

describe("conversation tools in config.json", () => {
  it("says what is wrong with an entry, not only that it is wrong", () => {
    expect(() => parseAppConfig({ agent: { conversationTools: [{ kind: "mcp" }] } })).toThrow(
      /conversationTools\[0\]\.server/,
    );
    expect(() => parseAppConfig({ agent: { conversationTools: [{ kind: "usr" }] } })).toThrow(
      /Expected 'user' \| 'read' \| 'web' \| 'mcp'/,
    );
  });

  it("refuses MCP names an agent would read as another rule", () => {
    const tools = (server: string, tools?: string[]) =>
      parseAppConfig({
        agent: { conversationTools: [{ kind: "mcp", server, ...defined({ tools }) }] },
      });
    expect(() => tools("a,Bash")).toThrow(/invalid MCP server name/);
    expect(() => tools("calendar", ["list),Bash(curl"])).toThrow(/invalid MCP tool name/);
    expect(tools("calendar", ["list_events"]).agent.conversationTools).toEqual([
      { kind: "mcp", server: "calendar", tools: ["list_events"] },
    ]);
  });
});

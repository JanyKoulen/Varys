import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, parseAppConfig, savePlaceChoice } from "../../src/cli/config.js";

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

  it("reads the speaker and camera of a config from before places as the one place's", () => {
    expect(parseAppConfig({ devices: { speaker: "kitchen", camera: "desk" } }).places).toEqual({
      home: { devices: "all", folders: "all", speaker: "kitchen", camera: "desk" },
    });
    expect(parseAppConfig({ devices: {} }).places).toEqual({
      home: { devices: "all", folders: "all" },
    });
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
    ["an unknown role", { places: { home: { nose: "phone" } } }],
  ])("rejects %s", (_label, raw) => {
    expect(() => parseAppConfig(raw)).toThrow(ConfigError);
  });

  it("keeps a pick, and moves an old devices section into places", async () => {
    await writeFile(
      file,
      JSON.stringify({ openai: { apiKey: "" }, devices: { speaker: "kitchen" } }, null, 2),
    );
    await savePlaceChoice(file, "home", "camera", "User One's iPhone");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
      openai: { apiKey: "" },
      places: {
        home: { devices: "all", folders: "all", camera: "User One's iPhone", speaker: "kitchen" },
      },
    });
    await savePlaceChoice(file, "home", "speaker", undefined);
    expect(JSON.parse(await readFile(file, "utf8")).places).toEqual({
      home: { devices: "all", folders: "all", camera: "User One's iPhone" },
    });
  });
});

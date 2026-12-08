import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandContext } from "../../src/cli/command.js";
import { command, settingsOf } from "../../src/cli/commands/devices.js";
import { type ControlClient, NotRunningError } from "../../src/control/control-client.js";
import type { NearbyDevice, PlacesResponse } from "../../src/control/control-protocol.js";
import { varysPaths } from "../../src/core/paths.js";
import { traceFilePath } from "../../src/core/trace-file.js";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "varys-devices-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** A place whose options are these devices, each on for these roles. */
function placeWith(on: { id: string; name: string; roles: string[] }[]) {
  const options = (role: string) =>
    on.filter((device) => device.roles.includes(role)).map(({ id, name }) => ({ id, name }));
  return {
    id: "home",
    name: "Home",
    chosen: {},
    using: {},
    options: {
      microphone: options("microphone"),
      camera: options("camera"),
      speaker: options("speaker"),
    },
  };
}

/** Runs `varys devices …`, with Varys running when `places` is given. */
async function devices(
  args: string[],
  places?: (sinceMs: number) => PlacesResponse["places"],
  nearby: NearbyDevice[] = [],
) {
  const out: string[] = [];
  const err: string[] = [];
  const start = new Date(2026, 10, 22, 18, 0).getTime();
  let time = start;
  const client = {
    async places() {
      if (places === undefined) throw new NotRunningError();
      return places(time - start);
    },
    async nearby() {
      return nearby;
    },
  } as unknown as ControlClient;
  const context: CommandContext = {
    output: { out: (line) => out.push(line), err: (line) => err.push(line) },
    paths: varysPaths({ VARYS_HOME: home }),
    client,
    env: {},
    readStdin: async () => "",
    // Each look at the time is a few seconds on, so waiting for a device takes no time.
    now: () => {
      time += 5000;
      return new Date(time);
    },
    wait: async () => {},
  };
  const code = await command.run(args, context);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const config = () => join(home, "config.json");
const saved = async () => JSON.parse(await readFile(config(), "utf8"));

describe("varys devices", () => {
  it("reads settings as their entry's fields", () => {
    expect(
      settingsOf(["--url", "rtsp://cam/1", "--frames-per-second", "1", "--echo-cancelling"]),
    ).toEqual({ url: "rtsp://cam/1", framesPerSecond: 1, echoCancelling: true });
    expect(settingsOf(["--speaker=paplay --raw", "--camera", '["a","b"]'])).toEqual({
      speaker: "paplay --raw",
      camera: ["a", "b"],
    });
    expect(settingsOf(["--headers", '{"Authorization":"Bearer t"}'])).toEqual({
      headers: { Authorization: "Bearer t" },
    });
    expect(settingsOf(["url"])).toBeUndefined();
    // A key of digits stays the key it is.
    expect(settingsOf(["--token", "0123456789", "--key", "123456789012345678901"])).toEqual({
      token: "0123456789",
      key: "123456789012345678901",
    });
  });

  it("adds a camera, keeping the rest of config.json", async () => {
    await writeFile(config(), JSON.stringify({ findSpeakers: false }));
    const result = await devices(["add", "camera", "Front door", "--url", "rtsp://cam/stream2"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("Added the camera Front door.");
    expect(result.out).toContain("Varys isn't running; it uses it from its next start.");
    expect(await saved()).toEqual({
      findSpeakers: false,
      cameras: [{ name: "Front door", url: "rtsp://cam/stream2" }],
    });
  });

  it("changes a device of the same name rather than adding another", async () => {
    await devices(["add", "camera", "Front door", "--url", "rtsp://cam/1"]);
    const result = await devices(["add", "cameras", "front door", "--url", "rtsp://cam/2"]);
    expect(result.out).toContain("Changed the camera front door.");
    expect((await saved()).cameras).toEqual([{ name: "front door", url: "rtsp://cam/2" }]);
  });

  it("says what is wrong with a setting, and writes nothing", async () => {
    const result = await devices(["add", "camera", "Garage", "--url", "192.168.1.20"]);
    expect(result.code).toBe(2);
    expect(result.err).toContain("rtsp://");
    await expect(readFile(config(), "utf8")).rejects.toThrow();
    expect((await devices(["add", "toaster", "Kitchen"])).code).toBe(2);
    expect((await devices(["add", "program", "Kitchen mic"])).err).toContain(
      "needs a microphone, speaker or camera program",
    );
  });

  it("keeps a name to one device, whatever its kind", async () => {
    await devices(["add", "camera", "Porch", "--url", "rtsp://cam/1"]);
    const result = await devices(["add", "program", "porch", "--microphone", "parec"]);
    expect(result.code).toBe(2);
    expect(result.err).toContain("needs a name no other device has");
  });

  it("says when a running Varys has the device on", async () => {
    const result = await devices(
      [
        "add",
        "program",
        "Kitchen mic",
        "--microphone",
        "arecord -q -r 16000 -c 1 -f S16_LE -t raw",
      ],
      () => [
        placeWith([{ id: "program-kitchen-mic", name: "Kitchen mic", roles: ["microphone"] }]),
      ],
    );
    expect(result.out).toContain("Kitchen mic is on, as a microphone.");
    expect(result.out).toContain('varys use mic "Kitchen mic"');
  });

  it("doesn't take a changed device's old settings, still on, for the new ones", async () => {
    await writeFile(
      config(),
      JSON.stringify({ cameras: [{ name: "Front door", url: "rtsp://192.168.1.20/stream" }] }),
    );
    // The old address is on until the running Varys reads config.json again, a couple of
    // seconds on; the new one, mistyped, never comes on.
    const result = await devices(
      ["add", "camera", "Front door", "--url", "rtsp://192.168.1.200/stream"],
      (sinceMs) => [
        placeWith(
          sinceMs < 6000
            ? [{ id: "camera-front-door", name: "Front door", roles: ["camera"] }]
            : [],
        ),
      ],
    );
    expect(result.out).toContain("Changed the camera Front door.");
    expect(result.out).not.toContain("Front door is on");
  });

  it("says what Varys last said about a device that doesn't come on", async () => {
    const paths = varysPaths({ VARYS_HOME: home });
    await mkdir(paths.logs, { recursive: true });
    await writeFile(
      traceFilePath(paths.logs, new Date(2026, 10, 22, 18, 0)),
      [
        "==== Varys started Sun",
        "  server: Front door: no picture (it didn't accept the user name and password); trying again",
      ].join("\n"),
    );
    const result = await devices(["add", "camera", "Front door", "--url", "rtsp://cam/1"], () => [
      placeWith([]),
    ]);
    expect(result.out).toContain(
      "Front door isn't on yet: no picture (it didn't accept the user name and password); trying again.",
    );
  });

  it("lists the devices config.json adds, and which are on", async () => {
    expect((await devices([])).out).toContain("config.json adds no devices.");
    await devices(["add", "camera", "Front door", "--url", "rtsp://cam/1"]);
    await devices(["add", "program", "Echo", "--speaker", "paplay --raw"]);
    const result = await devices([], () => [
      placeWith([{ id: "camera-front-door", name: "Front door", roles: ["camera"] }]),
    ]);
    expect(result.out).toContain("Front door (camera): on as camera");
    expect(result.out).toContain("Echo (program): not on");
  });

  it("offers the devices Varys found on the network that nothing uses yet", async () => {
    const tv = { id: "cast-bb22", name: 'Living room 55" screen', found: true, model: "TV" };
    const mini = { id: "cast-aa11", name: "Hall speaker", found: true };
    const home = {
      ...placeWith([]),
      chosen: { speaker: "Hall speaker" },
      using: { speaker: mini },
      options: { microphone: [], camera: [], speaker: [mini, tv] },
    };
    const result = await devices([], () => [home]);
    expect(result.out).toContain("Found on the network, not in use yet:");
    expect(result.out).toContain(
      `Living room 55" screen (TV, speaker): varys use speaker 'Living room 55" screen'`,
    );
    expect(result.out).not.toContain("Hall speaker (speaker)");
    const none = await devices([], () => [
      { ...home, chosen: {}, using: {}, options: { ...home.options, speaker: [] } },
    ]);
    expect(none.out).not.toContain("Found on the network");
  });

  it("lists the cameras found on the network that aren't added yet, and how to add each", async () => {
    const result = await devices([], () => [placeWith([])], [
      {
        id: "onvif-2419",
        kind: "camera",
        name: "Front door",
        model: "E1 Pro",
        address: "192.168.1.40",
      },
    ]);
    expect(result.out).toContain(
      "Cameras on the network, not added yet (each needs its password):",
    );
    expect(result.out).toContain(
      'Front door (E1 Pro) at 192.168.1.40: varys devices add camera "Front door" --url "rtsp://user:password@192.168.1.40:554/…"',
    );
  });

  it("takes a device out by its name", async () => {
    await devices(["add", "camera", "Front door", "--url", "rtsp://cam/1"]);
    const result = await devices(["remove", "front", "door"]);
    expect(result.out).toContain("Took out the camera Front door");
    expect((await saved()).cameras).toEqual([]);
    const missing = await devices(["remove", "Attic"]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("no device called Attic");
  });
});

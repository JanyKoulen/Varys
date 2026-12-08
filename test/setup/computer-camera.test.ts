import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ControlClient, NotRunningError } from "../../src/control/control-client.js";
import type { PlacesResponse, UseRequest } from "../../src/control/control-protocol.js";
import { varysPaths } from "../../src/core/paths.js";
import {
  type CameraSwitch,
  turnComputerCameraOff,
  turnComputerCameraOn,
} from "../../src/setup/computer-camera.js";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "varys-camera-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const config = () => join(home, "config.json");
const saved = async () => JSON.parse(await readFile(config(), "utf8"));

function place(cameras: { id: string; name: string }[]): PlacesResponse["places"][number] {
  return {
    id: "home",
    name: "Home",
    chosen: {},
    using: {},
    options: { microphone: [], camera: cameras, speaker: [] },
  } as PlacesResponse["places"][number];
}

/** A running Varys whose places have these cameras, or none running. */
function switchFor(
  cameras: (() => { id: string; name: string }[]) | undefined,
  extra: Partial<CameraSwitch> = {},
) {
  const used: UseRequest[] = [];
  const client = {
    async places() {
      if (cameras === undefined) throw new NotRunningError();
      return [place(cameras())];
    },
    async use(request: UseRequest) {
      if (cameras === undefined) throw new NotRunningError();
      used.push(request);
      return { place: "home", ready: true };
    },
  } as unknown as ControlClient;
  const context: CameraSwitch = {
    paths: varysPaths({ VARYS_HOME: home }),
    client,
    platform: "linux",
    waitMs: 2000,
    checkMs: 10,
    ...extra,
  };
  return { context, used };
}

describe("this computer's camera, from the terminal", () => {
  it("adds it to config.json and picks it once Varys has it on", async () => {
    await writeFile(config(), JSON.stringify({ findSpeakers: false }));
    let looks = 0;
    const { context, used } = switchFor(() =>
      // Varys reads config.json again a moment later.
      ++looks < 3 ? [] : [{ id: "webcam-computer-camera", name: "Computer camera" }],
    );
    const result = await turnComputerCameraOn(context);
    expect(result).toEqual({ ok: true, name: "Computer camera", state: "on" });
    expect(await saved()).toEqual({ findSpeakers: false, webcams: [{ name: "Computer camera" }] });
    expect(used).toEqual([{ role: "camera", device: "webcam-computer-camera", place: "home" }]);
  });

  it("keeps the camera named before, and takes another when named", async () => {
    await writeFile(config(), JSON.stringify({ webcams: [{ name: "Desk", camera: "Logitech" }] }));
    const { context } = switchFor(undefined);
    expect(await turnComputerCameraOn(context)).toEqual({
      ok: true,
      name: "Desk",
      state: "not running",
    });
    expect((await saved()).webcams).toEqual([{ name: "Desk", camera: "Logitech" }]);
    await turnComputerCameraOn(context, "/dev/video2");
    expect((await saved()).webcams).toEqual([{ name: "Desk", camera: "/dev/video2" }]);
  });

  it("doesn't take the camera on before for the one just named", async () => {
    await writeFile(
      config(),
      JSON.stringify({ webcams: [{ name: "Desk", camera: "/dev/video0" }] }),
    );
    // The running Varys has /dev/video0 on until it reads config.json again; then it starts the
    // entry over with /dev/video4, which never comes on.
    const readAt = Date.now() + 100;
    const { context, used } = switchFor(
      () => (Date.now() < readAt ? [{ id: "webcam-desk", name: "Desk" }] : []),
      { waitMs: 300, followMs: 200 },
    );
    expect(await turnComputerCameraOn(context, "/dev/video4")).toEqual({
      ok: true,
      name: "Desk",
      state: "not on",
    });
    expect(used).toEqual([]);
  });

  it("says why when the Mac doesn't allow the camera, and adds nothing", async () => {
    await writeFile(config(), "{}");
    const { context } = switchFor(undefined, {
      platform: "darwin",
      askMac: async () => "macOS doesn't allow the camera for this terminal.",
    });
    expect(await turnComputerCameraOn(context)).toEqual({
      ok: false,
      reason: "macOS doesn't allow the camera for this terminal.",
    });
    expect(await saved()).toEqual({});
  });

  it("takes it out, and a place that picked it goes back to automatic", async () => {
    await writeFile(
      config(),
      JSON.stringify({
        webcams: [{ name: "Mac camera" }],
        places: { home: { camera: "Mac camera", microphone: "Phone" } },
      }),
    );
    const stopped = switchFor(undefined);
    expect(await turnComputerCameraOff(stopped.context)).toEqual(["Mac camera"]);
    const after = await saved();
    expect(after.webcams).toEqual([]);
    expect(after.places.home.camera).toBeUndefined();
    expect(after.places.home.microphone).toBe("Phone");
    expect(await turnComputerCameraOff(stopped.context)).toEqual([]);
  });

  it("tells a running Varys to pick the camera automatically again", async () => {
    await writeFile(
      config(),
      JSON.stringify({
        webcams: [{ name: "Mac camera" }],
        places: { home: { camera: "Mac camera" } },
      }),
    );
    const { context, used } = switchFor(() => []);
    await turnComputerCameraOff(context);
    expect(used).toEqual([{ role: "camera", place: "home" }]);
  });
});

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import jpeg from "jpeg-js";
import { afterEach, describe, expect, it } from "vitest";
import type { FoundCamera } from "../../src/sensors/onvif-discovery.js";
import type { CameraNews } from "../../src/server/camera-addresses.js";
import { cameraNews, withHost } from "../../src/server/camera-addresses.js";
import type { RunningServer } from "../../src/server/start.js";
import { keepCameraNews } from "../../src/setup/config.js";
import { startTestServer } from "./helpers.js";

const porch: FoundCamera = {
  id: "2419",
  name: "Porch",
  address: "192.168.1.40",
  service: "http://192.168.1.40:8000/onvif/device_service",
  from: "192.168.1.40",
};
const url = "rtsp://admin:p%40ss@192.168.1.40:554/h264Preview_01_sub";

describe("following a camera to its new address", () => {
  it("changes only the host of an address", () => {
    expect(withHost(url, "192.168.1.77")).toBe(
      "rtsp://admin:p%40ss@192.168.1.77:554/h264Preview_01_sub",
    );
    expect(withHost("http://cam.local/snap.jpg?x=1", "10.0.0.5")).toBe(
      "http://10.0.0.5/snap.jpg?x=1",
    );
    expect(withHost("/dev/video0", "10.0.0.5")).toBeUndefined();
  });

  it("learns a camera's id where config.json says it is", () => {
    expect(cameraNews([porch], [{ name: "Porch", url }], () => true)).toEqual([
      { name: "Porch", id: "2419" },
    ]);
    // Two cameras answering from one address can't say which it is.
    expect(
      cameraNews([porch, { ...porch, id: "99" }], [{ name: "Porch", url }], () => true),
    ).toEqual([]);
  });

  it("follows a camera that stopped working to where its id is now", () => {
    const moved = { ...porch, address: "192.168.1.77", from: "192.168.1.77" };
    expect(cameraNews([moved], [{ name: "Porch", url, id: "2419" }], () => false)).toEqual([
      {
        name: "Porch",
        url: "rtsp://admin:p%40ss@192.168.1.77:554/h264Preview_01_sub",
        moved: { from: "192.168.1.40", to: "192.168.1.77" },
      },
    ]);
    // One that works stays: a camera may answer on two addresses.
    expect(cameraNews([moved], [{ name: "Porch", url, id: "2419" }], () => true)).toEqual([]);
    // Not onto another camera's address.
    expect(
      cameraNews(
        [moved],
        [
          { name: "Porch", url, id: "2419" },
          { name: "Garage", url: "rtsp://192.168.1.77/stream" },
        ],
        () => false,
      ),
    ).toEqual([]);
  });

  it("follows a camera only to the computer that answered for it, on the home network", () => {
    const camera = { name: "Porch", url, id: "2419" };
    // Another computer answering for the camera can't send its password to a third one.
    const elsewhere = { ...porch, address: "192.168.1.77", from: "192.168.1.66" };
    expect(cameraNews([elsewhere], [camera], () => false)).toEqual([]);
    expect(cameraNews([{ ...elsewhere, from: undefined }], [camera], () => false)).toEqual([]);
    // Nor anywhere off the home network.
    const outside = { ...porch, address: "203.0.113.5", from: "203.0.113.5" };
    expect(cameraNews([outside], [camera], () => false)).toEqual([]);
    // Nor can it give the camera's address an id of its own.
    expect(
      cameraNews(
        [{ ...porch, id: "99", from: "192.168.1.66" }],
        [{ name: "Porch", url }],
        () => true,
      ),
    ).toEqual([]);
  });

  it("keeps the id and the new address in config.json, and nothing else", async () => {
    const folder = await mkdtemp(join(tmpdir(), "varys-cameras-"));
    try {
      const path = join(folder, "config.json");
      const config = {
        agent: { default: "claude-code" },
        cameras: [
          { name: "Porch", url, framesPerSecond: 1 },
          { name: "Garage", url: "rtsp://192.168.1.41/stream" },
        ],
      };
      await writeFile(path, JSON.stringify(config));
      await keepCameraNews(path, [{ name: "porch", id: "2419" }]);
      await keepCameraNews(path, [{ name: "Porch", url: withHost(url, "192.168.1.77") ?? "" }]);
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
        ...config,
        cameras: [
          {
            name: "Porch",
            url: "rtsp://admin:p%40ss@192.168.1.77:554/h264Preview_01_sub",
            framesPerSecond: 1,
            id: "2419",
          },
          config.cameras[1],
        ],
      });
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});

function picture(): Uint8Array {
  const width = 16;
  const height = 8;
  const data = Buffer.alloc(width * height * 4, 128);
  return new Uint8Array(jpeg.encode({ data, width, height }, 80).data);
}

describe("a camera the router gave a new address", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("is found by its id and works again, without anyone editing config.json", async () => {
    // The camera, now at 127.0.0.1; config.json still has an address that no longer answers.
    const frame = picture();
    const camera = createServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "image/jpeg" });
      response.end(frame);
    });
    servers.push(camera);
    await new Promise<void>((resolve) => camera.listen(0, "127.0.0.1", resolve));
    const port = (camera.address() as AddressInfo).port;
    const entry = { name: "Porch", url: `http://old-porch.invalid:${port}/snap.jpg`, id: "2419" };
    const kept: CameraNews[][] = [];
    const lines: string[] = [];
    // As config.json and its follower would: what is kept is used.
    let current = { ...entry };
    let running: RunningServer | undefined;
    const t = await startTestServer({
      addedDevices: { cameras: [entry] },
      findOnvifCameras: async () => [{ ...porch, address: "127.0.0.1", from: "127.0.0.1" }],
      cameraCheckMs: 50,
      log: (line) => lines.push(line),
      keepCameras: async (news) => {
        kept.push([...news]);
        for (const each of news) {
          if (each.name === current.name && each.url !== undefined)
            current = { ...current, url: each.url };
        }
        if (running === undefined) throw new Error("not started yet");
        running.setAddedDevices({ cameras: [current] });
      },
    });
    running = t.server;
    try {
      await expect
        .poll(() => t.server.sensorStatus("camera-porch")?.camera, { timeout: 5000 })
        .toBe(true);
      expect(current.url).toBe(`http://127.0.0.1:${port}/snap.jpg`);
      expect(lines).toContain(
        "Porch is at 127.0.0.1 now, not old-porch.invalid; Varys follows it there",
      );
    } finally {
      await t.cleanup();
    }
  });
});

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import jpeg from "jpeg-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestServer, type TestServer } from "./helpers.js";

function picture(): Buffer {
  const data = Buffer.alloc(8 * 8 * 4, 128);
  return jpeg.encode({ data, width: 8, height: 8 }, 80).data;
}

/** A camera on the network that Varys reads by its address. */
describe("a network camera", () => {
  let t: TestServer;
  let camera: Server;
  let up = true;
  const lines: string[] = [];

  beforeAll(async () => {
    camera = createServer((_request, response) => {
      if (!up) {
        response.writeHead(503);
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "image/jpeg" });
      response.end(picture());
    });
    await new Promise<void>((resolve) => camera.listen(0, "127.0.0.1", resolve));
    const port = (camera.address() as AddressInfo).port;
    t = await startTestServer({
      addedDevices: {
        cameras: [
          { name: "Front door", url: `http://127.0.0.1:${port}/snap.jpg`, framesPerSecond: 5 },
        ],
      },
      deviceTools: { retryMs: 20 },
      log: (line) => lines.push(line),
    });
  });
  afterAll(async () => {
    await t.cleanup();
    camera.closeAllConnections();
    await new Promise((resolve) => camera.close(resolve));
  });

  it("is a device of its own, and the place's camera", async () => {
    expect(t.server.addedDevices()).toEqual([
      { id: "camera-front-door", name: "Front door", kind: "camera" },
    ]);
    await expect.poll(() => t.server.places.device("home", "camera")?.name).toBe("Front door");
    expect(t.server.sensorStatus("camera-front-door")).toEqual({
      camera: true,
      microphone: false,
      speaker: false,
    });
    expect(t.server.places.device("home", "microphone")).toBeUndefined();
    expect(t.server.places.device("home", "speaker")).toBeUndefined();
    // Not even for a moment, before it said it has only a camera.
    expect(lines.filter((line) => line.includes("speaker of Front door"))).toEqual([]);
    expect(lines).toContain("Front door: camera on");
  });

  it("gives Varys its picture", async () => {
    const frame = await t.server.frames.latestFrame("home");
    expect(Buffer.from(frame).equals(picture())).toBe(true);
  });

  it("stops being the camera while it sends no picture", async () => {
    up = false;
    await expect.poll(() => t.server.places.device("home", "camera")).toBeUndefined();
    up = true;
    await expect.poll(() => t.server.places.device("home", "camera")?.name).toBe("Front door");
  });
});

/** Cameras added to and taken out of config.json while Varys runs. */
describe("a camera added while Varys runs", () => {
  it("comes on without a restart, and goes when it is taken out", async () => {
    const camera = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "image/jpeg" });
      response.end(picture());
    });
    await new Promise<void>((resolve) => camera.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(camera.address() as AddressInfo).port}/snap.jpg`;
    const t = await startTestServer({ deviceTools: { retryMs: 20 } });
    try {
      expect(t.server.addedDevices()).toEqual([]);
      t.server.setAddedDevices({ cameras: [{ name: "Porch", url }] });
      expect(t.server.addedDevices()).toEqual([
        { id: "camera-porch", name: "Porch", kind: "camera" },
      ]);
      await expect.poll(() => t.server.places.device("home", "camera")?.name).toBe("Porch");
      t.server.setAddedDevices({ cameras: [] });
      expect(t.server.sensorStatus("camera-porch")).toBeUndefined();
      await expect.poll(() => t.server.places.device("home", "camera")).toBeUndefined();
    } finally {
      await t.cleanup();
      camera.closeAllConnections();
      await new Promise((resolve) => camera.close(resolve));
    }
  });
});

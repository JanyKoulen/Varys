import { describe, expect, it } from "vitest";
import type { FoundCamera } from "../../src/sensors/onvif-discovery.js";
import { notAdded } from "../../src/server/device-search.js";
import { startTestServer } from "./helpers.js";

const porch: FoundCamera = {
  id: "2419",
  name: "Porch",
  model: "E1 Pro",
  address: "192.168.1.40",
  service: "http://192.168.1.40:8000/onvif/device_service",
};
const garage: FoundCamera = { ...porch, id: "77aa", name: "Garage", address: "192.168.1.41" };

describe("cameras found on the network", () => {
  it("offers only those no camera in config.json reaches yet", () => {
    expect(
      notAdded([porch, garage], {
        cameras: [
          { name: "Porch", url: "rtsp://admin:secret@192.168.1.40:554/h264Preview_01_sub" },
        ],
        programs: [{ name: "Mic", microphone: "parec" }],
      }),
    ).toEqual([
      {
        id: "onvif-77aa",
        kind: "camera",
        name: "Garage",
        model: "E1 Pro",
        address: "192.168.1.41",
      },
    ]);
  });

  it("are looked for while Varys runs, and listed", async () => {
    const t = await startTestServer({ findOnvifCameras: async () => [porch] });
    try {
      await expect.poll(() => t.server.nearby().map((camera) => camera.name)).toEqual(["Porch"]);
      t.server.setAddedDevices({
        cameras: [{ name: "Porch", url: "rtsp://192.168.1.40/stream2" }],
      });
      expect(t.server.nearby()).toEqual([]);
    } finally {
      await t.cleanup();
    }
  });
});

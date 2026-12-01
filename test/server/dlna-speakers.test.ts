import { describe, expect, it } from "vitest";
import type { DlnaDevice } from "../../src/sensors/dlna-discovery.js";
import { startTestServer } from "./helpers.js";

const soundbar: DlnaDevice = {
  id: "49e1",
  name: "Soundbar",
  model: "HW-Q990D",
  address: "192.168.1.40",
  control: "http://192.168.1.40:9197/upnp/control/AVTransport1",
};

describe("speakers that play over DLNA", () => {
  it("are offered as found speakers, used only once picked", async () => {
    const t = await startTestServer({ findDlnaDevices: async () => [soundbar] });
    try {
      await expect
        .poll(() => t.server.places.list()[0]?.options.speaker.map((device) => device.name))
        .toEqual(["Soundbar"]);
      expect(t.server.dlnaSpeakers()).toEqual([
        { id: "dlna-49e1", name: "Soundbar", namedByDevice: true, found: true, model: "HW-Q990D" },
      ]);
      expect(t.server.places.device("home", "speaker")).toBeUndefined();
    } finally {
      await t.cleanup();
    }
  });

  it("leave a TV that is a Cast device too to Cast", async () => {
    const t = await startTestServer({
      findCastDevices: async () => [
        { name: "Den TV", address: "192.168.1.40", port: 8009, id: "aa", model: "TV" },
      ],
      findDlnaDevices: async () => [soundbar],
    });
    try {
      await expect
        .poll(() => t.server.places.list()[0]?.options.speaker.map((device) => device.name))
        .toEqual(["Den TV"]);
      expect(t.server.dlnaSpeakers()).toEqual([]);
    } finally {
      await t.cleanup();
    }
  });
});

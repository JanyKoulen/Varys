import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { DeviceKind, DeviceLink } from "../../src/sensors/device-kind.js";
import { listAddedDevices, startAddedDevices } from "../../src/sensors/device-kinds.js";
import { createSensorHub } from "../../src/sensors/hub.js";

/** A kind of device whose devices the test turns on and off by hand. */
function fakeKind() {
  const links = new Map<string, DeviceLink>();
  const closed: string[] = [];
  const kind: DeviceKind<{ name: string; [setting: string]: unknown }> = {
    key: "bells",
    noun: "bell",
    entry: z.strictObject({ name: z.string() }),
    deviceId: (entry) => `bell-${entry.name.toLowerCase()}`,
    start(entry, link) {
      links.set(entry.name, link);
      return { close: () => closed.push(entry.name) };
    },
  };
  return { kind, links, closed };
}

describe("devices config.json adds", () => {
  it("lists each kind's devices by id, name and kind", () => {
    const { kind } = fakeKind();
    expect(listAddedDevices({ bells: [{ name: "Front" }, { name: "Back" }] }, [kind])).toEqual([
      { id: "bell-front", name: "Front", kind: "bell" },
      { id: "bell-back", name: "Back", kind: "bell" },
    ]);
    expect(listAddedDevices({}, [kind])).toEqual([]);
  });

  it("are devices from the start, with nothing on until their kind says so", () => {
    const { kind, links } = fakeKind();
    const hub = createSensorHub();
    const running = startAddedDevices({ bells: [{ name: "Front" }] }, hub, { log() {} }, [kind]);
    expect(hub.status("bell-front")).toEqual({ camera: false, microphone: false, speaker: false });
    links.get("Front")?.status({ camera: true, microphone: false, speaker: false });
    expect(hub.status("bell-front")?.camera).toBe(true);
    running.close();
  });

  it("stop being reached and leave the hub when closed", () => {
    const { kind, closed } = fakeKind();
    const hub = createSensorHub();
    const running = startAddedDevices(
      { bells: [{ name: "Front" }, { name: "Back" }] },
      hub,
      { log() {} },
      [kind],
    );
    running.close();
    expect(closed).toEqual(["Front", "Back"]);
    expect(hub.status("bell-front")).toBeUndefined();
  });
});

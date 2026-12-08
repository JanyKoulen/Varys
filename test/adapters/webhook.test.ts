import { request } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { checkAdapter } from "../../src/sensors/adapter-check.js";
import { adapterDeviceKind } from "../../src/sensors/adapter-device.js";
import { findAdapter, shippedAdaptersFolder } from "../../src/sensors/adapters.js";
import { startAddedDevices } from "../../src/sensors/device-kinds.js";
import { createSensorHub, type DeviceEvent } from "../../src/sensors/hub.js";

// The webhook adapter as Varys runs it, listening on a free port its log names.

function post(port: number, path: string, token: string, body: Buffer, type: string) {
  return new Promise<number>((resolve, reject) => {
    const sent = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": type },
      },
      (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      },
    );
    sent.on("error", reject);
    sent.end(body);
  });
}

describe("the webhook adapter Varys ships", () => {
  it("turns a call to its address into an event with its picture", async () => {
    const hub = createSensorHub();
    const events: DeviceEvent[] = [];
    const lines: string[] = [];
    hub.onEvent((_id, event) => events.push(event));
    const running = startAddedDevices(
      {
        adapters: [
          {
            name: "Front door",
            adapter: "webhook",
            token: "a-long-test-token",
            port: 0,
            events: ["doorbell_pressed"],
          },
        ],
      },
      hub,
      { log: (line) => lines.push(line), adapterFolders: [shippedAdaptersFolder()], retryMs: 50 },
      [adapterDeviceKind],
    );
    try {
      await vi.waitFor(
        () => expect(hub.status("adapter-front-door")?.events).toEqual(["doorbell_pressed"]),
        { timeout: 5000 },
      );
      const port = Number(/Listening for events on port (\d+)/.exec(lines.join("\n"))?.[1]);
      expect(port).toBeGreaterThan(0);
      const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
      expect(await post(port, "/event/doorbell_pressed", "wrong", jpeg, "image/jpeg")).toBe(401);
      expect(
        await post(port, "/event/doorbell_pressed", "a-long-test-token", jpeg, "image/jpeg"),
      ).toBe(202);
      await vi.waitFor(() => expect(events).toEqual([{ name: "doorbell_pressed" }]));
      expect([...(await hub.frameSource.latestFrame("adapter-front-door"))]).toEqual([...jpeg]);
    } finally {
      running.close();
    }
  });

  it("won't start with a short token, and says how to make one", async () => {
    const report = await checkAdapter(await findAdapter("webhook", [shippedAdaptersFolder()]), {
      settings: { token: "short", port: 0 },
      seconds: 0.5,
    });
    expect(report.ok).toBe(false);
    expect(report.lines.map((line) => line.text).join("\n")).toContain(
      "the token must be at least 16 characters; make one with: openssl rand -hex 16",
    );
  });

  it("makes an address that keeps sending wrong tokens wait", async () => {
    const lines: string[] = [];
    const running = startAddedDevices(
      { adapters: [{ name: "Gate", adapter: "webhook", token: "a-long-test-token", port: 0 }] },
      createSensorHub(),
      { log: (line) => lines.push(line), adapterFolders: [shippedAdaptersFolder()], retryMs: 50 },
      [adapterDeviceKind],
    );
    try {
      await vi.waitFor(() => expect(lines.join("\n")).toMatch(/Listening for events on port/), {
        timeout: 5000,
      });
      const port = Number(/Listening for events on port (\d+)/.exec(lines.join("\n"))?.[1]);
      const call = (token: string) => post(port, "/health", token, Buffer.alloc(0), "text/plain");
      for (let tries = 0; tries < 10; tries += 1) expect(await call("wrong")).toBe(401);
      expect(await call("wrong")).toBe(429);
      expect(await call("a-long-test-token")).toBe(429);
    } finally {
      running.close();
    }
  });

  it("lists at most 32 events in its status, as many as Varys reads", async () => {
    const events = Array.from({ length: 40 }, (_, index) => `event_${index}`);
    const report = await checkAdapter(await findAdapter("webhook", [shippedAdaptersFolder()]), {
      settings: { token: "a-long-test-token", port: 0, events },
      seconds: 0.5,
    });
    expect(report.lines.filter((line) => line.level !== "ok")).toEqual([]);
    expect(report.lines.map((line) => line.text)).toContain(
      `Says it has no camera, microphone or speaker, and events ${events.slice(0, 32).join(", ")}.`,
    );
  });
});

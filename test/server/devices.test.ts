import { mkdir, mkdtemp, readdir, readFile, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDeviceStore } from "../../src/server/devices.js";
import { newToken } from "../../src/server/tokens.js";

describe("device store", () => {
  let dir: string;
  let path: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "varys-devices-"));
    path = join(dir, "devices.json");
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("authenticates a device by its token and stores only a hash", async () => {
    const store = await openDeviceStore(path);
    const { device, token } = await store.add("Kitchen phone");
    expect(store.authenticate(token)).toEqual(device);
    expect(store.authenticate(newToken())).toBeUndefined();

    const saved = await readFile(path, "utf8");
    expect(saved).not.toContain(token);
    expect(saved).toContain("Kitchen phone");
    expect(JSON.stringify(store.list())).not.toContain("tokenHash");
  });

  it("gives a second phone with the same name a number, so the two can be told apart", async () => {
    const store = await openDeviceStore(path);
    expect((await store.add("iPhone")).device.name).toBe("iPhone");
    expect((await store.add("iphone")).device.name).toBe("iphone 2");
    expect((await store.add("iPhone")).device.name).toBe("iPhone 3");
    expect((await store.add("Kitchen")).device.name).toBe("Kitchen");
  });

  it("persists devices across restarts", async () => {
    const first = await openDeviceStore(path);
    const { device, token } = await first.add("Desk phone");
    const second = await openDeviceStore(path);
    expect(second.list()).toEqual([device]);
    expect(second.authenticate(token)?.id).toBe(device.id);
  });

  it("revokes a device so its token stops working", async () => {
    const store = await openDeviceStore(path);
    const { device, token } = await store.add("Old phone");
    expect(await store.revoke(device.id)).toBe(true);
    expect(await store.revoke(device.id)).toBe(false);
    expect(store.authenticate(token)).toBeUndefined();
    expect((await openDeviceStore(path)).list()).toEqual([]);
  });

  it("records when a device was last seen", async () => {
    const store = await openDeviceStore(path, { now: () => new Date("2026-10-18T08:00:00Z") });
    const { device } = await store.add("Hall phone");
    await store.touch(device.id);
    expect(store.get(device.id)?.lastSeenAt).toBe("2026-10-18T08:00:00.000Z");
  });

  it("flushes writes that are still in flight", async () => {
    const store = await openDeviceStore(path);
    const { device } = await store.add("Phone");
    const pending = store.touch(device.id);
    await store.flush();
    await expect(pending).resolves.toBeUndefined();
    expect((await readdir(dir)).sort()).toEqual(["devices.json"]);
  });

  it("forgets a phone whose pairing could not be saved, so it never shows as paired", async () => {
    const store = await openDeviceStore(path);
    // Something in the file's way, as a full disk or a locked file would be.
    await mkdir(path);
    await expect(store.add("Lost phone")).rejects.toThrow();
    expect(store.list()).toEqual([]);

    await rmdir(path);
    await store.add("Real phone");
    expect((await openDeviceStore(path)).list().map((device) => device.name)).toEqual([
      "Real phone",
    ]);
  });

  it("sets a damaged file aside and starts with no devices, so phones can pair again", async () => {
    const aside = join(dir, "devices.damaged.json");
    for (const damaged of ["", "{ nope", JSON.stringify({ version: 1, devices: [{ id: "x" }] })]) {
      await writeFile(path, damaged);
      const lines: string[] = [];
      const store = await openDeviceStore(path, { log: (line) => lines.push(line) });
      expect(store.list()).toEqual([]);
      expect(await readFile(aside, "utf8")).toBe(damaged);
      expect(lines).toEqual([expect.stringContaining("devices.damaged.json")]);
      await expect(stat(path)).rejects.toThrow();
      const { device } = await store.add("Kitchen phone");
      expect((await openDeviceStore(path)).list()).toEqual([device]);
    }
  });

  it.skipIf(process.platform === "win32")("is readable by the owner only", async () => {
    const store = await openDeviceStore(path);
    await store.add("Phone");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it("knows a device pairing again only when exactly one of that name is away at another address", async () => {
    const store = await openDeviceStore(path);
    const away = () => false;
    const { device: phone } = await store.add("iPhone");
    // Never seen at an address: nothing to go by.
    expect(store.returning("iPhone", "10.0.0.7", away)).toBeUndefined();
    await store.touch(phone.id, "192.168.1.20");
    expect(store.returning("iPhone", "192.168.1.20", away)).toBeUndefined();
    expect(store.returning("iPhone", "10.0.0.7", () => true)).toBeUndefined();
    expect(store.returning("Pixel", "10.0.0.7", away)).toBeUndefined();
    expect(store.returning("iPhone", "10.0.0.7", away)?.id).toBe(phone.id);

    const { token } = await store.renew(phone.id, "10.0.0.7");
    expect(store.authenticate(token)?.host).toBe("10.0.0.7");
    expect((await openDeviceStore(path)).get(phone.id)?.host).toBe("10.0.0.7");

    // Two of that name away: which one it is can't be told.
    const { device: second } = await store.add("iPhone");
    await store.touch(second.id, "192.168.1.20");
    expect(store.returning("iPhone", "172.16.0.9", away)).toBeUndefined();
  });
});

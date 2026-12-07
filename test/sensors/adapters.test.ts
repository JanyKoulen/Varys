import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  adapterSettings,
  findAdapter,
  listAdapters,
  readAdapter,
  secretValues,
  shippedAdaptersFolder,
} from "../../src/sensors/adapters.js";

const manifest = {
  name: "doorbell",
  version: "0.1.0",
  about: "A doorbell.",
  protocol: 1,
  run: ["node", "main.mjs"],
  settings: {
    port: { about: "Its port.", default: 8790 },
    token: { about: "Its key.", secret: true, required: true },
  },
  offers: ["events"],
};

describe("adapter folders", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "varys-adapters-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const write = async (folder: string, json: unknown) => {
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "adapter.json"), JSON.stringify(json));
  };

  it("finds an adapter by name, the user's own over one Varys ships", async () => {
    const mine = join(dir, "mine");
    const shipped = join(dir, "shipped");
    await write(join(mine, "doorbell"), { ...manifest, version: "0.2.0" });
    await write(join(shipped, "doorbell"), manifest);
    await write(join(shipped, "button"), { ...manifest, name: "button" });

    expect((await findAdapter("doorbell", [mine, shipped])).manifest.version).toBe("0.2.0");
    expect((await findAdapter("button", [mine, shipped])).folder).toBe(join(shipped, "button"));
    await expect(findAdapter("bell", [mine, shipped])).rejects.toThrow(
      "There is no adapter called bell",
    );
    await expect(findAdapter("../etc", [mine])).rejects.toThrow();
    const listed = await listAdapters([mine, shipped]);
    expect(listed.adapters.map((adapter) => adapter.manifest.version)).toEqual(["0.1.0", "0.2.0"]);
  });

  it("says what is wrong with an adapter.json", async () => {
    await write(join(dir, "a"), { ...manifest, run: [] });
    await expect(readAdapter(join(dir, "a"))).rejects.toThrow("adapter.json: run");
    await write(join(dir, "b"), { ...manifest, protocol: 2 });
    await expect(readAdapter(join(dir, "b"))).rejects.toThrow("update Varys");
    await write(join(dir, "c"), { ...manifest, settings: { name: { about: "x" } } });
    await expect(readAdapter(join(dir, "c"))).rejects.toThrow("can't be called");
    // Found by its folder's name and listed by its own, so a folder called otherwise is wrong.
    await write(join(dir, "bell"), manifest);
    await expect(readAdapter(join(dir, "bell"))).rejects.toThrow(
      "calls it doorbell; name its folder doorbell too",
    );
  });

  it("gives a device its settings over the defaults, and names a missing one", () => {
    const parsed = { ...manifest, settings: manifest.settings };
    expect(
      adapterSettings(parsed, { name: "Front door", adapter: "doorbell", token: "s3cret" }),
    ).toEqual({ port: 8790, token: "s3cret" });
    expect(() => adapterSettings(parsed, { name: "Front door", adapter: "doorbell" })).toThrow(
      "needs --token",
    );
    expect(secretValues(parsed, { port: 8790, token: "s3cret" })).toEqual(["s3cret"]);
  });

  it("ships adapters that read", async () => {
    const { adapters, problems } = await listAdapters([shippedAdaptersFolder()]);
    expect(problems).toEqual([]);
    expect(adapters.map((adapter) => adapter.manifest.name)).toContain("webhook");
  });
});

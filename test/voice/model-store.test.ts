import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  installModel,
  isModelInstalled,
  ModelInstallError,
  type ModelSpec,
} from "../../src/voice/model-store.js";
import { fakeFetch, streamResponse } from "./helpers.js";

const payload = new TextEncoder().encode("pretend model bytes");
const payloadHash = createHash("sha256").update(payload).digest("hex");

function spec(overrides: Partial<ModelSpec> = {}): ModelSpec {
  return {
    id: "test-model",
    url: "https://example.com/test-model.tar.bz2",
    sha256: payloadHash,
    size: payload.byteLength,
    kind: "archive",
    target: "test-model-v1",
    ...overrides,
  };
}

/** Pretends to unpack by writing the archive's bytes into the expected directory. */
async function fakeExtract(archive: string, into: string): Promise<void> {
  await mkdir(join(into, "test-model-v1"));
  await writeFile(join(into, "test-model-v1", "model.onnx"), await readFile(archive));
}

describe("model store", () => {
  let modelsDir: string;

  beforeEach(async () => {
    modelsDir = await mkdtemp(join(tmpdir(), "varys-models-"));
  });

  afterEach(async () => {
    await rm(modelsDir, { recursive: true, force: true });
  });

  async function leftovers(): Promise<string[]> {
    return (await readdir(modelsDir)).filter((name) => name === ".downloads");
  }

  it("downloads, verifies and unpacks an archive", async () => {
    const fetch = fakeFetch(streamResponse([payload.subarray(0, 5), payload.subarray(5)]));
    const progress: number[] = [];

    const path = await installModel(spec(), {
      modelsDir,
      fetch,
      extract: fakeExtract,
      onProgress: (received) => progress.push(received),
    });

    expect(path).toBe(join(modelsDir, "test-model-v1"));
    expect(await readFile(join(path, "model.onnx"))).toEqual(Buffer.from(payload));
    expect(fetch.requests[0]?.url).toBe("https://example.com/test-model.tar.bz2");
    expect(progress).toEqual([5, payload.byteLength]);
    expect(await leftovers()).toEqual([]);
  });

  it("stores single-file models without unpacking", async () => {
    const fetch = fakeFetch(streamResponse([payload]));
    const path = await installModel(spec({ kind: "file", target: "vad.onnx" }), {
      modelsDir,
      fetch,
    });
    expect(await readFile(path)).toEqual(Buffer.from(payload));
  });

  it("skips the download when the model is already installed", async () => {
    await mkdir(join(modelsDir, "test-model-v1"));
    const fetch = fakeFetch();
    await installModel(spec(), { modelsDir, fetch, extract: fakeExtract });
    expect(fetch.requests).toEqual([]);
  });

  it("rejects a download with the wrong checksum and leaves nothing behind", async () => {
    const fetch = fakeFetch(streamResponse([payload]));
    await expect(
      installModel(spec({ sha256: "0".repeat(64) }), { modelsDir, fetch, extract: fakeExtract }),
    ).rejects.toThrow(new ModelInstallError("The test-model download failed its checksum"));
    expect(await isModelInstalled(modelsDir, spec())).toBe(false);
    expect(await leftovers()).toEqual([]);
  });

  it("rejects truncated and oversized downloads", async () => {
    await expect(
      installModel(spec({ size: payload.byteLength + 1 }), {
        modelsDir,
        fetch: fakeFetch(streamResponse([payload])),
        extract: fakeExtract,
      }),
    ).rejects.toThrow("download was incomplete");
    await expect(
      installModel(spec({ size: 4 }), {
        modelsDir,
        fetch: fakeFetch(streamResponse([payload])),
        extract: fakeExtract,
      }),
    ).rejects.toThrow("larger than expected");
  });

  it("reports HTTP failures", async () => {
    const fetch = fakeFetch(new Response("missing", { status: 404 }));
    await expect(installModel(spec(), { modelsDir, fetch, extract: fakeExtract })).rejects.toThrow(
      "Downloading the test-model model failed: HTTP 404",
    );
  });

  it("fails when the archive lacks the expected directory", async () => {
    const fetch = fakeFetch(streamResponse([payload]));
    await expect(
      installModel(spec(), { modelsDir, fetch, extract: async () => {} }),
    ).rejects.toThrow("did not contain test-model-v1");
    expect(await leftovers()).toEqual([]);
  });
});

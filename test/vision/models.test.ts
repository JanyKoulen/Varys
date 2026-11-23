import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ensureModel,
  isVisionModelInstalled,
  type VisionModelSpec,
  visionModelPath,
} from "../../src/vision/models.js";

const payload = new TextEncoder().encode("not really a model, just test bytes");

const spec: VisionModelSpec = {
  id: "test-model",
  file: "test-model.onnx",
  url: "https://models.example.test/test-model.onnx",
  sha256: createHash("sha256").update(payload).digest("hex"),
  bytes: payload.length,
  license: "Apache-2.0",
};

function fakeFetch(body: Uint8Array | null, status = 200) {
  const calls: string[] = [];
  const fetchImpl = async (input: string | URL | Request) => {
    calls.push(String(input));
    return new Response(body, { status });
  };
  return { calls, fetch: fetchImpl };
}

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "varys-models-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("ensureModel", () => {
  it("downloads into the models folder and reports progress", async () => {
    const { calls, fetch } = fakeFetch(payload);
    const progress: number[] = [];
    const path = await ensureModel(spec, {
      home,
      fetch,
      onProgress: (received) => progress.push(received),
    });
    expect(path).toBe(join(home, "models", "test-model.onnx"));
    expect(new Uint8Array(await readFile(path))).toEqual(payload);
    expect(calls).toEqual([spec.url]);
    expect(progress.at(-1)).toBe(payload.length);
    expect(await isVisionModelInstalled(spec, home)).toBe(true);
  });

  it("skips the download when the model is already installed", async () => {
    await ensureModel(spec, { home, fetch: fakeFetch(payload).fetch });
    const second = fakeFetch(payload);
    await ensureModel(spec, { home, fetch: second.fetch });
    expect(second.calls).toEqual([]);
  });

  it("rejects a file with the wrong checksum and leaves nothing behind", async () => {
    const tampered = payload.slice();
    tampered[0] = (tampered[0] as number) ^ 1;
    await expect(ensureModel(spec, { home, fetch: fakeFetch(tampered).fetch })).rejects.toThrow(
      /checksum/,
    );
    expect(await readdir(join(home, "models"))).toEqual([]);
  });

  it("rejects truncated and oversized downloads", async () => {
    await expect(
      ensureModel(spec, { home, fetch: fakeFetch(payload.slice(0, 5)).fetch }),
    ).rejects.toThrow(/incomplete/);
    const bigger = new Uint8Array(payload.length + 1);
    await expect(ensureModel(spec, { home, fetch: fakeFetch(bigger).fetch })).rejects.toThrow(
      /larger than expected/,
    );
    expect(await readdir(join(home, "models"))).toEqual([]);
  });

  it("reports HTTP errors", async () => {
    await expect(ensureModel(spec, { home, fetch: fakeFetch(null, 404).fetch })).rejects.toThrow(
      /HTTP 404/,
    );
  });

  it("stops a download that is called off, and leaves nothing behind", async () => {
    const stop = new AbortController();
    const never = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload.slice(0, 5));
      },
    });
    const pending = ensureModel(spec, {
      home,
      fetch: async () => new Response(never),
      signal: stop.signal,
    });
    stop.abort();
    await expect(pending).rejects.toThrow();
    expect(await readdir(join(home, "models"))).toEqual([]);
  });

  it("replaces a file of the wrong size", async () => {
    await ensureModel(spec, { home, fetch: fakeFetch(payload).fetch });
    await writeFile(visionModelPath(spec, home), "partial");
    expect(await isVisionModelInstalled(spec, home)).toBe(false);
    await ensureModel(spec, { home, fetch: fakeFetch(payload).fetch });
    expect(new Uint8Array(await readFile(visionModelPath(spec, home)))).toEqual(payload);
  });
});

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  installModel,
  isModelInstalled,
  ModelInstallError,
  type ModelSpec,
  requireModel,
  tarProgram,
} from "../../src/core/model-store.js";
import { fakeFetch, streamResponse } from "../voice/helpers.js";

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

  it("removes the version it replaces once the new one is in, and nothing else", async () => {
    await mkdir(join(modelsDir, "test-model-v0"));
    await writeFile(join(modelsDir, "test-model-v0", "model.onnx"), "old");
    await mkdir(join(modelsDir, "other-model"));
    const fetch = fakeFetch(streamResponse([payload]));

    await installModel(spec({ replaces: ["test-model-v0"] }), {
      modelsDir,
      fetch,
      extract: fakeExtract,
    });

    expect((await readdir(modelsDir)).sort()).toEqual(["other-model", "test-model-v1"]);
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

  it("finds a model cut short, so native code never loads it, and downloads it again", async () => {
    const whole = spec({ files: { "model.onnx": payload.byteLength } });
    await mkdir(join(modelsDir, "test-model-v1"));
    await writeFile(join(modelsDir, "test-model-v1", "model.onnx"), payload.subarray(0, 4));
    await writeFile(join(modelsDir, "vad.onnx"), payload.subarray(0, 4));
    expect(await isModelInstalled(modelsDir, whole)).toBe(false);
    await expect(requireModel(modelsDir, whole)).rejects.toThrow(
      new ModelInstallError(
        'The test-model model is damaged. Run "varys setup" to download it again.',
      ),
    );
    const file = spec({ kind: "file", target: "vad.onnx" });
    await expect(requireModel(modelsDir, file)).rejects.toThrow("damaged");

    const fetch = fakeFetch(streamResponse([payload]));
    const path = await installModel(whole, { modelsDir, fetch, extract: fakeExtract });
    expect(await readFile(join(path, "model.onnx"))).toEqual(Buffer.from(payload));
    expect(await requireModel(modelsDir, whole)).toBe(path);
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

  it("gives up on a download that stops sending, and leaves nothing behind", async () => {
    // Like fetch, the body fails with the signal's reason once the signal aborts.
    const hanging = async (_url: string, init: RequestInit) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(payload.subarray(0, 5));
            init.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
          },
        }),
      );
    await expect(
      installModel(spec(), {
        modelsDir,
        fetch: hanging,
        extract: fakeExtract,
        stallMs: 50,
      }),
    ).rejects.toThrow(ModelInstallError);
    expect(await leftovers()).toEqual([]);
  });

  it("gives up on a server that never answers", async () => {
    const silent = (_url: string, init: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    await expect(
      installModel(spec(), { modelsDir, fetch: silent, extract: fakeExtract, stallMs: 50 }),
    ).rejects.toThrow("The test-model download stalled: nothing came for");
  });

  it("removes downloads left unfinished long ago, but not one still going", async () => {
    const downloads = join(modelsDir, ".downloads");
    const old = join(downloads, "parakeet-old");
    const going = join(downloads, "sounds-going");
    await mkdir(old, { recursive: true });
    await mkdir(going, { recursive: true });
    await writeFile(join(old, "download"), "half a model");
    await writeFile(join(going, "download"), "a model coming in");
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
    await utimes(join(old, "download"), twoHoursAgo, twoHoursAgo);
    await utimes(old, twoHoursAgo, twoHoursAgo);

    await installModel(spec(), {
      modelsDir,
      fetch: fakeFetch(streamResponse([payload])),
      extract: fakeExtract,
    });

    expect(await readdir(downloads)).toEqual(["sounds-going"]);
  });

  it("fails when the archive lacks the expected directory", async () => {
    const fetch = fakeFetch(streamResponse([payload]));
    await expect(
      installModel(spec(), { modelsDir, fetch, extract: async () => {} }),
    ).rejects.toThrow("did not contain test-model-v1");
    expect(await leftovers()).toEqual([]);
  });
});

describe("tarProgram", () => {
  it("unpacks with Windows' own tar there, not one Git Bash puts first on the PATH", async () => {
    const windows = await mkdtemp(join(tmpdir(), "varys-windows-"));
    try {
      expect(tarProgram("win32", { SystemRoot: windows })).toBe("tar");
      await mkdir(join(windows, "System32"));
      await writeFile(join(windows, "System32", "tar.exe"), "");
      expect(tarProgram("win32", { SystemRoot: windows })).toBe(
        join(windows, "System32", "tar.exe"),
      );
      expect(tarProgram("linux", { SystemRoot: windows })).toBe("tar");
    } finally {
      await rm(windows, { recursive: true, force: true });
    }
  });
});

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { access, mkdir, readdir, rename, rm, rmdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { downloadFetch } from "./download.js";
import type { FetchLike } from "./http.js";

// Downloads the local models (wake word, transcription, voices, vision) into `~/.varys/models`,
// checks each against its SHA-256, and finds a copy that was cut short before anything loads it. A
// download that stalls is started again; one left half done by a stopped Varys is cleaned up.

export interface ModelSpec {
  /** Short name used in messages, such as "kokoro". */
  id: string;
  url: string;
  sha256: string;
  /** Download size in bytes. */
  size: number;
  /** "archive" downloads are extracted; "file" downloads are stored as they are. */
  kind: "archive" | "file";
  /** Directory (for archives) or file name created under the models folder. */
  target: string;
  /**
   * For an archive, the size in bytes of files Varys loads from it, by their path in `target`,
   * so a damaged copy is found before it is loaded.
   */
  files?: Readonly<Record<string, number>>;
  /** Where earlier versions of this model were stored, removed once it is installed. */
  replaces?: readonly string[];
}

export interface InstallOptions {
  modelsDir: string;
  fetch?: FetchLike;
  extract?: (archive: string, into: string) => Promise<void>;
  onProgress?: (received: number, total: number) => void;
  signal?: AbortSignal;
  /** A download that sends nothing for this long has stalled and fails. Defaults to 30 s. */
  stallMs?: number;
  now?: () => number;
}

/**
 * Hugging Face's downloads give up after 10 s without data. A model is hundreds of megabytes
 * over home Wi-Fi, so Varys waits a little longer before it starts again from nothing.
 */
const defaultStallMs = 30_000;

/**
 * An unfinished download this old was left by a Varys that was stopped partway, e.g. with
 * Ctrl-C during setup: a running one writes at least every `stallMs`.
 */
const leftoverMs = 60 * 60_000;

export class ModelInstallError extends Error {
  override name = "ModelInstallError";
}

export function modelPath(modelsDir: string, spec: ModelSpec): string {
  return join(modelsDir, spec.target);
}

/**
 * Whether a model is there and the size it was downloaded at. A model file cut short, e.g. by a
 * full disk or a copy stopped halfway, aborts the native code that loads it, beyond any catch.
 */
async function modelState(
  modelsDir: string,
  spec: ModelSpec,
): Promise<"missing" | "damaged" | "whole"> {
  const path = modelPath(modelsDir, spec);
  try {
    await access(path);
  } catch {
    return "missing";
  }
  const sizes: [string, number][] =
    spec.kind === "file"
      ? [[path, spec.size]]
      : Object.entries(spec.files ?? {}).map(([name, size]) => [join(path, name), size]);
  for (const [file, size] of sizes) {
    try {
      if ((await stat(file)).size !== size) return "damaged";
    } catch {
      return "damaged";
    }
  }
  return "whole";
}

export async function isModelInstalled(modelsDir: string, spec: ModelSpec): Promise<boolean> {
  return (await modelState(modelsDir, spec)) === "whole";
}

export async function requireModel(modelsDir: string, spec: ModelSpec): Promise<string> {
  const state = await modelState(modelsDir, spec);
  if (state === "missing") {
    throw new ModelInstallError(
      `The ${spec.id} model is not installed. Run "varys setup" to download it.`,
    );
  }
  if (state === "damaged") {
    throw new ModelInstallError(
      `The ${spec.id} model is damaged. Run "varys setup" to download it again.`,
    );
  }
  return modelPath(modelsDir, spec);
}

/**
 * Downloads, verifies and unpacks a model. Does nothing if it is already installed, and
 * replaces a damaged one.
 */
export async function installModel(spec: ModelSpec, options: InstallOptions): Promise<string> {
  const destination = modelPath(options.modelsDir, spec);
  const state = await modelState(options.modelsDir, spec);
  if (state === "whole") return destination;

  const downloadsDir = join(options.modelsDir, ".downloads");
  await removeLeftovers(downloadsDir, (options.now ?? Date.now)() - leftoverMs);
  const workDir = join(downloadsDir, `${spec.id}-${randomUUID()}`);
  await mkdir(workDir, { recursive: true });
  try {
    const download = join(workDir, "download");
    await downloadVerified(spec, download, options);
    let staged = download;
    if (spec.kind === "archive") {
      const unpacked = join(workDir, "unpacked");
      await mkdir(unpacked);
      await (options.extract ?? extractWithTar)(download, unpacked);
      staged = join(unpacked, spec.target);
      try {
        await access(staged);
      } catch {
        throw new ModelInstallError(`The ${spec.id} archive did not contain ${spec.target}`);
      }
    }
    if (state === "damaged") await rm(destination, { recursive: true, force: true });
    try {
      await rename(staged, destination);
    } catch (error) {
      // Another install may have finished first; that copy is just as good.
      if (!(await isModelInstalled(options.modelsDir, spec))) throw error;
    }
    for (const earlier of spec.replaces ?? []) {
      await rm(join(options.modelsDir, earlier), { recursive: true, force: true });
    }
    return destination;
  } finally {
    await rm(workDir, { recursive: true, force: true });
    // Fails harmlessly while another install is still using the folder.
    await rmdir(downloadsDir).catch(() => undefined);
  }
}

/**
 * Downloads to `file` and checks its size and checksum on the way, so nothing unverified is
 * ever unpacked. Fails once nothing has come for `stallMs`, or when `signal` aborts.
 */
async function downloadVerified(
  spec: ModelSpec,
  file: string,
  options: InstallOptions,
): Promise<void> {
  const stallMs = options.stallMs ?? defaultStallMs;
  const stall = new AbortController();
  let stalled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waitForData = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      stalled = true;
      stall.abort();
    }, stallMs);
  };
  const signal =
    options.signal === undefined ? stall.signal : AbortSignal.any([options.signal, stall.signal]);

  const hash = createHash("sha256");
  let received = 0;
  /** Checks and counts each piece on its way to the file. */
  async function* verified(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
    for await (const chunk of chunks) {
      waitForData();
      received += chunk.byteLength;
      if (received > spec.size) {
        throw new ModelInstallError(`The ${spec.id} download is larger than expected`);
      }
      hash.update(chunk);
      options.onProgress?.(received, spec.size);
      yield chunk;
    }
  }

  waitForData();
  try {
    const response = await (options.fetch ?? downloadFetch)(spec.url, { signal });
    if (!response.ok || response.body === null) {
      throw new ModelInstallError(
        `Downloading the ${spec.id} model failed: HTTP ${response.status}`,
      );
    }
    await pipeline(response.body, verified, createWriteStream(file), { signal });
  } catch (error) {
    if (stalled) {
      throw new ModelInstallError(
        `The ${spec.id} download stalled: nothing came for ${Math.round(stallMs / 1000)} s`,
      );
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
  if (received !== spec.size) {
    throw new ModelInstallError(`The ${spec.id} download was incomplete`);
  }
  if (hash.digest("hex") !== spec.sha256) {
    throw new ModelInstallError(`The ${spec.id} download failed its checksum`);
  }
}

/** Removes unfinished downloads nothing has written to since `before`. */
async function removeLeftovers(downloadsDir: string, before: number): Promise<void> {
  let names: string[];
  try {
    names = await readdir(downloadsDir);
  } catch {
    return;
  }
  await Promise.all(
    names.map(async (name) => {
      const dir = join(downloadsDir, name);
      if ((await lastWritten(dir)) < before) await rm(dir, { recursive: true, force: true });
    }),
  );
}

/** When anything in `dir`, or the folder itself, was last written; never stale if unknown. */
async function lastWritten(dir: string): Promise<number> {
  try {
    const times = [(await stat(dir)).mtimeMs];
    for (const name of await readdir(dir)) times.push((await stat(join(dir, name))).mtimeMs);
    return Math.max(...times);
  } catch {
    // Gone already, or being written right now.
    return Number.POSITIVE_INFINITY;
  }
}

/**
 * The tar that unpacks models. On Windows it is Windows' own (bsdtar, in System32): the GNU tar
 * that comes first on the PATH in Git Bash reads an archive at "C:\…" as a file on a computer
 * called C, and fails.
 */
export function tarProgram(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform !== "win32") return "tar";
  const windows = env.SystemRoot ?? env.windir ?? env.WINDIR ?? "C:\\Windows";
  const own = join(windows, "System32", "tar.exe");
  return existsSync(own) ? own : "tar";
}

/** Uses the system tar (GNU tar, or bsdtar on macOS and Windows), which detects compression. */
function extractWithTar(archive: string, into: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(tarProgram(), ["-xf", archive, "-C", into], {
      stdio: "ignore",
      windowsHide: true,
    });
    child.once("error", (error) =>
      reject(new ModelInstallError(`Could not run tar to unpack the model: ${error.message}`)),
    );
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new ModelInstallError(`tar could not unpack the model (exit code ${code})`));
    });
  });
}

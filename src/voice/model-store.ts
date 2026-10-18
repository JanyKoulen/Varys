import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, open, rename, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import type { FetchLike } from "./openai-http.js";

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
}

export interface InstallOptions {
  modelsDir: string;
  fetch?: FetchLike;
  extract?: (archive: string, into: string) => Promise<void>;
  onProgress?: (received: number, total: number) => void;
  signal?: AbortSignal;
}

export class ModelInstallError extends Error {
  override name = "ModelInstallError";
}

export function modelPath(modelsDir: string, spec: ModelSpec): string {
  return join(modelsDir, spec.target);
}

export async function isModelInstalled(modelsDir: string, spec: ModelSpec): Promise<boolean> {
  try {
    await access(modelPath(modelsDir, spec));
    return true;
  } catch {
    return false;
  }
}

export async function requireModel(modelsDir: string, spec: ModelSpec): Promise<string> {
  if (!(await isModelInstalled(modelsDir, spec))) {
    throw new ModelInstallError(
      `The ${spec.id} model is not installed. Run "varys setup" to download it.`,
    );
  }
  return modelPath(modelsDir, spec);
}

/** Downloads, verifies and unpacks a model. Does nothing if it is already installed. */
export async function installModel(spec: ModelSpec, options: InstallOptions): Promise<string> {
  const destination = modelPath(options.modelsDir, spec);
  if (await isModelInstalled(options.modelsDir, spec)) return destination;

  const downloadsDir = join(options.modelsDir, ".downloads");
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
    try {
      await rename(staged, destination);
    } catch (error) {
      // Another install may have finished first; that copy is just as good.
      if (!(await isModelInstalled(options.modelsDir, spec))) throw error;
    }
    return destination;
  } finally {
    await rm(workDir, { recursive: true, force: true });
    // Fails harmlessly while another install is still using the folder.
    await rmdir(downloadsDir).catch(() => undefined);
  }
}

async function downloadVerified(
  spec: ModelSpec,
  file: string,
  options: InstallOptions,
): Promise<void> {
  const fetchImpl = options.fetch ?? fetch;
  const response = await fetchImpl(spec.url, {
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (!response.ok || response.body === null) {
    throw new ModelInstallError(`Downloading the ${spec.id} model failed: HTTP ${response.status}`);
  }
  const hash = createHash("sha256");
  let received = 0;
  const out = await open(file, "w");
  try {
    for await (const chunk of response.body) {
      received += chunk.byteLength;
      if (received > spec.size) {
        throw new ModelInstallError(`The ${spec.id} download is larger than expected`);
      }
      hash.update(chunk);
      await out.write(chunk);
      options.onProgress?.(received, spec.size);
    }
  } finally {
    await out.close();
  }
  if (received !== spec.size) {
    throw new ModelInstallError(`The ${spec.id} download was incomplete`);
  }
  if (hash.digest("hex") !== spec.sha256) {
    throw new ModelInstallError(`The ${spec.id} download failed its checksum`);
  }
}

/** Uses the system tar (GNU tar, or bsdtar on macOS and Windows), which detects compression. */
function extractWithTar(archive: string, into: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("tar", ["-xf", archive, "-C", into], { stdio: "ignore" });
    child.once("error", (error) =>
      reject(new ModelInstallError(`Could not run tar to unpack the model: ${error.message}`)),
    );
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new ModelInstallError(`tar could not unpack the model (exit code ${code})`));
    });
  });
}

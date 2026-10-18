import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { varysPaths } from "../core/index.js";

export interface ModelSpec {
  id: string;
  /** File name under ~/.varys/models. Includes the upstream revision so updates never clash. */
  file: string;
  url: string;
  sha256: string;
  bytes: number;
  license: string;
}

const rfDetrRevision = "eae21cee0687a91bcf9fa071605c48d7705d2d91";
const rfDetrBase = `https://huggingface.co/onnx-community/rfdetr_nano-ONNX/resolve/${rfDetrRevision}/onnx`;

export const models = {
  "rf-detr-nano": {
    id: "rf-detr-nano",
    file: `rf-detr-nano-${rfDetrRevision.slice(0, 7)}.onnx`,
    url: `${rfDetrBase}/model.onnx`,
    sha256: "9cbac6b11ce34a03034e4d5a24cfac5f18632fd6761d1311dd640232088d7fee",
    bytes: 108_074_865,
    license: "Apache-2.0",
  },
  "rf-detr-nano-int8": {
    id: "rf-detr-nano-int8",
    file: `rf-detr-nano-int8-${rfDetrRevision.slice(0, 7)}.onnx`,
    url: `${rfDetrBase}/model_int8.onnx`,
    sha256: "b7ac65b911fdb07b2f3f17b4a4e3bfada76e202f8b9c536b91159945c9fea7e1",
    bytes: 28_825_949,
    license: "Apache-2.0",
  },
} as const satisfies Record<string, ModelSpec>;

export type ModelId = keyof typeof models;

/** `home` overrides the Varys home folder, otherwise ~/.varys or VARYS_HOME is used. */
function modelsDir(home?: string): string {
  return varysPaths(home === undefined ? process.env : { VARYS_HOME: home }).models;
}

export function modelPath(spec: ModelSpec, home?: string): string {
  return join(modelsDir(home), spec.file);
}

/** True when the model file is present with the expected size. The hash is checked at download. */
export async function isModelInstalled(spec: ModelSpec, home?: string): Promise<boolean> {
  try {
    const info = await stat(modelPath(spec, home));
    return info.isFile() && info.size === spec.bytes;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export interface DownloadOptions {
  home?: string;
  fetch?: typeof fetch;
  onProgress?: (receivedBytes: number, totalBytes: number) => void;
}

/**
 * Downloads the model into ~/.varys/models unless it is already there, and returns its path.
 * The file only appears under its final name after its size and SHA-256 match.
 */
export async function ensureModel(spec: ModelSpec, options: DownloadOptions = {}): Promise<string> {
  const target = modelPath(spec, options.home);
  if (await isModelInstalled(spec, options.home)) return target;

  const dir = modelsDir(options.home);
  await mkdir(dir, { recursive: true });
  const partial = join(dir, `.${spec.file}.${randomBytes(6).toString("hex")}.part`);
  try {
    const response = await (options.fetch ?? fetch)(spec.url, { redirect: "follow" });
    if (!response.ok || response.body === null) {
      throw new Error(`Downloading ${spec.id} failed with HTTP ${response.status}`);
    }
    const hash = createHash("sha256");
    let received = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length;
        if (received > spec.bytes) {
          callback(new Error(`Download of ${spec.id} is larger than expected`));
          return;
        }
        hash.update(chunk);
        options.onProgress?.(received, spec.bytes);
        callback(null, chunk);
      },
    });
    await pipeline(
      Readable.fromWeb(response.body as ReadableStream<Uint8Array>),
      meter,
      createWriteStream(partial, { flags: "wx" }),
    );
    if (received !== spec.bytes) {
      throw new Error(`Download of ${spec.id} is incomplete (${received} of ${spec.bytes} bytes)`);
    }
    const digest = hash.digest("hex");
    if (digest !== spec.sha256) {
      throw new Error(`Checksum mismatch for ${spec.id}: expected ${spec.sha256}, got ${digest}`);
    }
    await rename(partial, target);
    return target;
  } finally {
    await rm(partial, { force: true });
  }
}

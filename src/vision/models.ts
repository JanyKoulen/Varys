import { rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { FetchLike } from "../core/http.js";
import { varysPaths } from "../core/index.js";
import { installModel } from "../core/model-store.js";
import { errorCode } from "../core/unknown.js";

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

// The OpenCV model zoo keeps its models in Git LFS; this is where GitHub serves those files.
const openCvZooRevision = "48b10fa505aeb51fbd127fc60a5c660040e823b7";
const openCvZooBase = `https://media.githubusercontent.com/media/opencv/opencv_zoo/${openCvZooRevision}/models`;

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
  // Faces: YuNet finds them, SFace tells whose they are. fp32 SFace, because on a CPU the int8
  // file is slower (about 80 ms against 30 ms a face) for a quarter of the download.
  "face-detector-yunet": {
    id: "face-detector-yunet",
    file: `face-detector-yunet-2023mar-${openCvZooRevision.slice(0, 7)}.onnx`,
    url: `${openCvZooBase}/face_detection_yunet/face_detection_yunet_2023mar.onnx`,
    sha256: "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4",
    bytes: 232_589,
    license: "MIT",
  },
  "face-embedder-sface": {
    id: "face-embedder-sface",
    file: `face-embedder-sface-2021dec-${openCvZooRevision.slice(0, 7)}.onnx`,
    url: `${openCvZooBase}/face_recognition_sface/face_recognition_sface_2021dec.onnx`,
    sha256: "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79",
    bytes: 38_696_353,
    license: "Apache-2.0",
  },
} as const satisfies Record<string, ModelSpec>;

/** The models that tell who is in view. */
export const faceModels: readonly ModelSpec[] = [
  models["face-detector-yunet"],
  models["face-embedder-sface"],
];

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
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}

export interface DownloadOptions {
  home?: string;
  fetch?: FetchLike;
  onProgress?: (receivedBytes: number, totalBytes: number) => void;
  signal?: AbortSignal;
}

/**
 * Downloads the model into ~/.varys/models unless it is already there, and returns its path.
 * It downloads as every Varys model does (src/core/model-store.ts): the file only appears under
 * its final name after its size and SHA-256 match, a download that stalls fails instead of
 * waiting for ever, and one left by a Varys stopped partway is cleaned up.
 */
export async function ensureModel(spec: ModelSpec, options: DownloadOptions = {}): Promise<string> {
  if (await isModelInstalled(spec, options.home)) return modelPath(spec, options.home);
  // A file of another size is no good: it goes, and the model is downloaded again.
  await rm(modelPath(spec, options.home), { force: true });
  return installModel(
    {
      id: spec.id,
      url: spec.url,
      sha256: spec.sha256,
      size: spec.bytes,
      kind: "file",
      target: spec.file,
    },
    {
      modelsDir: modelsDir(options.home),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    },
  );
}

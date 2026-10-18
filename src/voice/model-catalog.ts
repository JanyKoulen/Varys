import type { ModelSpec } from "./model-store.js";

const sherpaReleases = "https://github.com/k2-fsa/sherpa-onnx/releases/download";

/** Kokoro-82M v1.0, int8, with 53 voices across nine languages (Apache-2.0). */
export const kokoroModel: ModelSpec = {
  id: "kokoro",
  url: `${sherpaReleases}/tts-models/kokoro-int8-multi-lang-v1_0.tar.bz2`,
  sha256: "4c3052abaa60943a341f193888cf6abd68787dae6ab8ae5c925a706caa247e4e",
  size: 132_303_094,
  kind: "archive",
  target: "kokoro-int8-multi-lang-v1_0",
};

/** NVIDIA Parakeet TDT 0.6B v3, int8, covering 25 European languages (CC-BY-4.0). */
export const parakeetModel: ModelSpec = {
  id: "parakeet",
  url: `${sherpaReleases}/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2`,
  sha256: "5793d0fd397c5778d2cf2126994d58e9d56b1be7c04d13c7a15bb1b4eafb16bf",
  size: 487_170_055,
  kind: "archive",
  target: "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8",
};

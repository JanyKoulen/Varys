import type { ModelSpec } from "../core/model-store.js";

const sherpaReleases = "https://github.com/k2-fsa/sherpa-onnx/releases/download";

/** Kokoro-82M v1.0, int8, with 53 voices across nine languages (Apache-2.0). */
export const kokoroModel: ModelSpec = {
  id: "kokoro",
  url: `${sherpaReleases}/tts-models/kokoro-int8-multi-lang-v1_0.tar.bz2`,
  sha256: "72c347230107ef8a31098ec4d468a605244beef5f1ed00db97efa13518800653",
  size: 132_353_410,
  kind: "archive",
  target: "kokoro-int8-multi-lang-v1_0",
};

/** NVIDIA Parakeet TDT 0.6B v3, int8, covering 25 European languages (CC-BY-4.0). */
export const parakeetModel: ModelSpec = {
  id: "parakeet",
  url: `${sherpaReleases}/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2`,
  sha256: "1495e91b59d7fc53ddca91f3431758ec99f8fa253fdb0e1e851be0f72b14b0f9",
  size: 487_211_443,
  kind: "archive",
  target: "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8",
};

/**
 * NVIDIA Parakeet TDT 110M, int8, English (CC-BY-4.0): hears speech near a device on this
 * computer, so only speech that may be for Varys goes on to a transcription in the cloud. It is
 * the transducer half of the TDT-CTC model, which unlike the CTC half can be told to expect a
 * word, Varys's name.
 */
export const nearbySpeechModel: ModelSpec = {
  id: "nearby-speech",
  url: `${sherpaReleases}/asr-models/sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8.tar.bz2`,
  sha256: "f628312e9fdf8686374cb01a69425c41732529d540860311f16f37cbc32cfe9b",
  size: 108_035_095,
  kind: "archive",
  target: "sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8",
  files: {
    "encoder.int8.onnx": 131_113_202,
    "decoder.int8.onnx": 3_955_863,
    "joiner.int8.onnx": 1_411_403,
    "tokens.txt": 9953,
  },
  replaces: ["sherpa-onnx-nemo-parakeet_tdt_ctc_110m-en-36000-int8"],
};

/**
 * A 3.3M-parameter streaming keyword spotter trained on GigaSpeech (Apache-2.0). The release
 * publishes no digest, so the checksum was recorded from the downloaded archive.
 */
export const keywordSpotterModel: ModelSpec = {
  id: "wake-word",
  url: `${sherpaReleases}/kws-models/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01.tar.bz2`,
  sha256: "f170013b4716e41b62b9bfd809687c207cef798ef9bc6534d524e17af9b6561a",
  size: 17_626_723,
  kind: "archive",
  target: "sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01",
  files: {
    "encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx": 4_807_159,
    "decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx": 277_985,
    "joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx": 163_380,
    "tokens.txt": 5006,
  },
};

/** Silero VAD (MIT), used to hear where a spoken command ends. */
export const speechDetectorModel: ModelSpec = {
  id: "speech-detector",
  url: `${sherpaReleases}/asr-models/silero_vad.onnx`,
  sha256: "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6",
  size: 643_854,
  kind: "file",
  target: "silero_vad.onnx",
};

/**
 * CED-tiny (Apache-2.0), a 5.5M-parameter audio tagger trained on AudioSet's 527 everyday
 * sounds, such as a doorbell, a smoke alarm or a baby crying. The release publishes no digest,
 * so the checksum was recorded from the downloaded archive.
 */
export const soundTaggerModel: ModelSpec = {
  id: "sounds",
  url: `${sherpaReleases}/audio-tagging-models/sherpa-onnx-ced-tiny-audio-tagging-2024-04-19.tar.bz2`,
  sha256: "84baf315b57d61aa69480c4fee878dab54cbc7be3e877db334e65d8b087e23c3",
  size: 28_531_989,
  kind: "archive",
  target: "sherpa-onnx-ced-tiny-audio-tagging-2024-04-19",
  files: { "model.int8.onnx": 6_133_417, "class_labels_indices.csv": 14_675 },
};

/**
 * NVIDIA TitaNet small (CC-BY-4.0), which tells one voice from another, so Varys acts on the
 * user's voice and not a TV's. The release publishes no digest, so the checksum was recorded
 * from the downloaded file.
 */
export const speakerModel: ModelSpec = {
  id: "voice-recognition",
  url: `${sherpaReleases}/speaker-recongition-models/nemo_en_titanet_small.onnx`,
  sha256: "ad4a1802485d8b34c722d2a9d04249662f2ece5d28a7a039063ca22f515a789e",
  size: 40_257_283,
  kind: "file",
  target: "nemo_en_titanet_small.onnx",
};

/**
 * Pipecat's Smart Turn v3.2 (BSD-2-Clause), int8: hears from how the user sounds, their pitch
 * and pace as well as their words, whether they are done talking or only pausing, in 23
 * languages. Pinned to a revision of its Hugging Face repository.
 */
export const turnModel: ModelSpec = {
  id: "turn",
  url: "https://huggingface.co/pipecat-ai/smart-turn-v3/resolve/f766f81d3cfdf7737ac64aad813d91bbfd56bf93/smart-turn-v3.2-cpu.onnx",
  sha256: "2bb026316b14a660486a75b1733cd3fbab8c2fd0314dc9af7be49f8cca967e4f",
  size: 8_679_182,
  kind: "file",
  target: "smart-turn-v3.2-cpu.onnx",
};

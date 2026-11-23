import { createRequire } from "node:module";

/**
 * The subset of sherpa-onnx-node that Varys uses. The package ships no type declarations, so
 * these mirror its JSDoc types and are kept as narrow as possible.
 */
export interface SherpaGeneratedAudio {
  samples: Float32Array;
  sampleRate: number;
}

export interface SherpaOfflineTts {
  readonly sampleRate: number;
  generateAsync(request: {
    text: string;
    sid: number;
    speed: number;
    onProgress?: (info: { samples: Float32Array; progress: number }) => number;
  }): Promise<SherpaGeneratedAudio>;
}

export interface SherpaOfflineTtsConfig {
  model: {
    kokoro: {
      model: string;
      voices: string;
      tokens: string;
      dataDir: string;
      lexicon?: string;
      dictDir?: string;
    };
    numThreads?: number;
  };
  maxNumSentences?: number;
}

export interface SherpaWaveform {
  samples: Float32Array;
  sampleRate: number;
}

export interface SherpaOfflineStream {
  acceptWaveform(waveform: SherpaWaveform): void;
}

export interface SherpaOfflineRecognizer {
  /** `hotwords`, phrases split by "/", are favoured in this stream (modified beam search only). */
  createStream(hotwords?: string): SherpaOfflineStream;
  decodeAsync(stream: SherpaOfflineStream): Promise<{ text: string }>;
}

export interface SherpaOfflineRecognizerConfig {
  featConfig: { sampleRate: number; featureDim: number };
  modelConfig: {
    transducer?: { encoder: string; decoder: string; joiner: string };
    nemoCtc?: { model: string };
    tokens: string;
    modelType?: string;
    numThreads?: number;
    /** "bpe" with `bpeVocab` lets hotwords be written as plain words. */
    modelingUnit?: string;
    bpeVocab?: string;
  };
  decodingMethod?: "greedy_search" | "modified_beam_search";
  maxActivePaths?: number;
  hotwordsScore?: number;
}

export interface SherpaOnlineStream {
  acceptWaveform(waveform: SherpaWaveform): void;
}

export interface SherpaSpeakerStream extends SherpaOnlineStream {
  inputFinished(): void;
}

export interface SherpaSpeakerEmbeddingExtractor {
  readonly dim: number;
  createStream(): SherpaSpeakerStream;
  /** Pass false to get a copy that stays valid. */
  compute(stream: SherpaSpeakerStream, enableExternalBuffer: false): Float32Array;
}

export interface SherpaKeywordSpotter {
  createStream(): SherpaOnlineStream;
  isReady(stream: SherpaOnlineStream): boolean;
  decode(stream: SherpaOnlineStream): void;
  reset(stream: SherpaOnlineStream): void;
  /** `keyword` is the phrase's `@` label, or empty when nothing was spotted. */
  getResult(stream: SherpaOnlineStream): { keyword: string };
}

export interface SherpaKeywordSpotterConfig {
  featConfig: { sampleRate: number; featureDim: number };
  modelConfig: {
    transducer: { encoder: string; decoder: string; joiner: string };
    tokens: string;
    numThreads?: number;
  };
  keywordsBuf: string;
  keywordsBufSize: number;
}

export interface SherpaVad {
  acceptWaveform(samples: Float32Array): void;
  isDetected(): boolean;
  isEmpty(): boolean;
  /** Pass false to get a copy; the default view is invalidated by pop(). */
  front(enableExternalBuffer: false): { start: number; samples: Float32Array };
  pop(): void;
  flush(): void;
}

export interface SherpaVadConfig {
  sileroVad: {
    model: string;
    threshold: number;
    minSilenceDuration: number;
    minSpeechDuration: number;
    maxSpeechDuration: number;
    windowSize: number;
  };
  sampleRate: number;
  numThreads: number;
}

export interface SherpaAudioTaggingConfig {
  model: { ced: string; numThreads?: number; debug?: number };
  labels: string;
}

export interface SherpaAudioTagging {
  createStream(): SherpaOfflineStream;
  /**
   * The `topK` most likely labels, most likely first. -1 gives the model's default top five,
   * not every label: pass the number of labels for all of them.
   */
  compute(stream: SherpaOfflineStream, topK?: number): { name: string; prob: number }[];
}

export interface SherpaModule {
  OfflineTts: { createAsync(config: SherpaOfflineTtsConfig): Promise<SherpaOfflineTts> };
  OfflineRecognizer: {
    createAsync(config: SherpaOfflineRecognizerConfig): Promise<SherpaOfflineRecognizer>;
  };
  KeywordSpotter: new (config: SherpaKeywordSpotterConfig) => SherpaKeywordSpotter;
  Vad: new (config: SherpaVadConfig, bufferSizeInSeconds: number) => SherpaVad;
  AudioTagging: new (config: SherpaAudioTaggingConfig) => SherpaAudioTagging;
  SpeakerEmbeddingExtractor: new (config: {
    model: string;
    numThreads?: number;
  }) => SherpaSpeakerEmbeddingExtractor;
}

let cached: SherpaModule | undefined;

/** Loads the native addon on first use so that importing Varys never requires it. */
export function loadSherpa(): SherpaModule {
  cached ??= createRequire(import.meta.url)("sherpa-onnx-node") as SherpaModule;
  return cached;
}

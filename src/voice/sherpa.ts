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

export interface SherpaModule {
  OfflineTts: { createAsync(config: SherpaOfflineTtsConfig): Promise<SherpaOfflineTts> };
}

let cached: SherpaModule | undefined;

/** Loads the native addon on first use so that importing Varys never requires it. */
export function loadSherpa(): SherpaModule {
  cached ??= createRequire(import.meta.url)("sherpa-onnx-node") as SherpaModule;
  return cached;
}

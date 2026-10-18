import { join } from "node:path";
import type { Pcm16Mono16k, Unsubscribe, WakeDetection, WakeWord } from "../core/index.js";
import { pcm16ToFloat } from "./audio.js";
import type { VoiceConfig, WakeWordSettings } from "./config.js";
import { keywordSpotterModel } from "./model-catalog.js";
import { requireModel } from "./model-store.js";
import { loadSherpa } from "./sherpa.js";

/**
 * "Hey Varys" in the spotter's BPE tokens, from `sherpa-onnx-cli text2token` with the model's
 * bpe.model. The second spelling catches the common "VAR-iss" pronunciation.
 */
const wakePhraseTokens = ["▁HE Y ▁VA RY S", "▁HE Y ▁VA RI S"];

export interface KeywordStream {
  /** Feeds 16 kHz float samples and reports whether the wake phrase was just heard. */
  accept(samples: Float32Array): boolean;
}

export interface KeywordSpotterEngine {
  createStream(): KeywordStream;
}

/** Detects the wake phrase in microphone audio that the caller feeds in, per device. */
export interface LocalWakeWord extends WakeWord {
  accept(deviceId: string, audio: Pcm16Mono16k): void;
  /** Drops the state kept for a device, for example when it disconnects. */
  forget(deviceId: string): void;
}

export interface WakeWordOptions {
  /** Ignore further detections on a device for this long after a wake. Defaults to 1.5 s. */
  cooldownMs?: number;
  now?: () => Date;
  onHandlerError?: (error: unknown) => void;
}

export interface WakeWordDependencies {
  loadEngine?: (modelDir: string, settings: WakeWordSettings) => Promise<KeywordSpotterEngine>;
}

export async function createWakeWord(
  config: VoiceConfig,
  options: WakeWordOptions = {},
  dependencies: WakeWordDependencies = {},
): Promise<LocalWakeWord> {
  const modelDir = await requireModel(config.modelsDir, keywordSpotterModel);
  const load = dependencies.loadEngine ?? loadKeywordSpotterEngine;
  return createWakeWordWithEngine(await load(modelDir, config.settings.wakeWord), options);
}

export function createWakeWordWithEngine(
  engine: KeywordSpotterEngine,
  options: WakeWordOptions = {},
): LocalWakeWord {
  const cooldownMs = options.cooldownMs ?? 1500;
  const now = options.now ?? (() => new Date());
  const onHandlerError =
    options.onHandlerError ??
    ((error: unknown) => console.error("A wake word handler failed:", error));
  const devices = new Map<string, { stream: KeywordStream; quietUntil: number }>();
  const handlers = new Set<(wake: WakeDetection) => void>();

  const notify = (wake: WakeDetection) => {
    for (const handler of [...handlers]) {
      try {
        handler(wake);
      } catch (error) {
        onHandlerError(error);
      }
    }
  };

  return {
    onWake(handler): Unsubscribe {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    accept(deviceId, audio) {
      let device = devices.get(deviceId);
      if (device === undefined) {
        device = { stream: engine.createStream(), quietUntil: 0 };
        devices.set(deviceId, device);
      }
      if (!device.stream.accept(pcm16ToFloat(audio))) return;
      const at = now();
      if (at.getTime() < device.quietUntil) return;
      device.quietUntil = at.getTime() + cooldownMs;
      notify({ deviceId, at: at.toISOString() });
    },
    forget(deviceId) {
      devices.delete(deviceId);
    },
  };
}

export function wakePhraseKeywords(settings: WakeWordSettings): string {
  return wakePhraseTokens
    .map((tokens) => `${tokens} :${settings.boost} #${settings.threshold} @HEY_VARYS\n`)
    .join("");
}

async function loadKeywordSpotterEngine(
  modelDir: string,
  settings: WakeWordSettings,
): Promise<KeywordSpotterEngine> {
  const file = (name: string) =>
    join(modelDir, `${name}-epoch-12-avg-2-chunk-16-left-64.int8.onnx`);
  const keywords = wakePhraseKeywords(settings);
  const spotter = new (loadSherpa().KeywordSpotter)({
    featConfig: { sampleRate: 16_000, featureDim: 80 },
    modelConfig: {
      transducer: { encoder: file("encoder"), decoder: file("decoder"), joiner: file("joiner") },
      tokens: join(modelDir, "tokens.txt"),
      numThreads: 1,
    },
    keywordsBuf: keywords,
    keywordsBufSize: Buffer.byteLength(keywords),
  });
  return {
    createStream() {
      const stream = spotter.createStream();
      return {
        accept(samples) {
          stream.acceptWaveform({ samples, sampleRate: 16_000 });
          let heard = false;
          while (spotter.isReady(stream)) {
            spotter.decode(stream);
            if (spotter.getResult(stream).keyword !== "") {
              heard = true;
              spotter.reset(stream);
            }
          }
          return heard;
        },
      };
    },
  };
}

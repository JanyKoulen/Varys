import { join } from "node:path";
import { defined } from "../core/defined.js";
import type { Unsubscribe } from "../core/event-bus.js";
import { requireModel } from "../core/model-store.js";
import type { Pcm16Mono16k, WakeDetection, WakeWord } from "../core/providers.js";
import { applyGain, pcm16ToFloat } from "./audio.js";
import type { VoiceConfig, WakeWordSettings } from "./config.js";
import { keywordSpotterModel } from "./model-catalog.js";
import { loadSherpa, type SherpaKeywordSpotter, type SherpaOnlineStream } from "./sherpa.js";

// "Hey Varys" on this computer: a small keyword spotter (sherpa-onnx) listens to every microphone
// and nothing it hears leaves the computer. It also reports near misses, so the trace shows when
// Varys almost woke. The spellings below are how the spotter's tokens write the name.

/**
 * Wake phrases in the spotter's BPE tokens, from the model's bpe.model. The second spelling of
 * each phrase catches the common "VAR-iss" pronunciation, and the last one "VAIR-eez", which
 * people say most: alone, the first three heard a user's own "Varys" 23 times in 64 and a range
 * of voices saying "Hey Varys" 16 times in 51; with it, 33 in 64 and 50 in 51. "Hi Varys",
 * "Okay Varys" and the name alone count too: people don't always say "hey".
 */
const nameTokens = ["▁VA RY S", "▁VA RI S", "▁ VER IES", "▁VA R IES"];
const wakePhrases: ReadonlyArray<{ label: string; tokens: readonly string[] }> = [
  { label: "hey_varys", tokens: nameTokens.map((tokens) => `▁HE Y ${tokens}`) },
  { label: "hi_varys", tokens: nameTokens.map((tokens) => `▁HI ${tokens}`) },
  { label: "okay_varys", tokens: nameTokens.map((tokens) => `▁OKAY ${tokens}`) },
  { label: "varys", tokens: nameTokens },
];

/** Thresholds below the wake threshold, used only to report how close a miss was. */
const nearMissThresholds = [0.05, 0.08, 0.1, 0.15, 0.2];

export interface KeywordDetection {
  wake: boolean;
  /**
   * Highest acoustic threshold the phrase cleared without reaching the wake threshold.
   * The spotter does not report its raw probability, so this is that threshold.
   */
  score?: number;
  /** Which phrase was heard, such as "hey varys". */
  phrase?: string;
}

export interface KeywordStream {
  /** Feeds 16 kHz float samples and reports whether the wake phrase was just heard. */
  accept(samples: Float32Array): KeywordDetection;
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

export interface WakeNearMiss {
  deviceId: string;
  score: number;
  phrase?: string;
  at: string;
}

export interface WakeWordOptions {
  /** Ignore further detections on a device for this long after a wake. Defaults to 1.5 s. */
  cooldownMs?: number;
  /** Don't report another near-miss on a device until this long has passed. Defaults to 2 s. */
  nearMissIntervalMs?: number;
  now?: () => Date;
  onHandlerError?: (error: unknown) => void;
  /** Called in verbose listening when a phrase was close but did not wake. */
  onNearMiss?: (near: WakeNearMiss) => void;
}

export interface SpotterLoadOptions {
  /** Load extra detectors so a near-miss can be reported with a score. */
  nearMiss?: boolean;
}

export interface WakeWordDependencies {
  loadEngine?: (
    modelDir: string,
    settings: WakeWordSettings,
    options: SpotterLoadOptions,
  ) => Promise<KeywordSpotterEngine>;
}

export async function createWakeWord(
  config: VoiceConfig,
  options: WakeWordOptions = {},
  dependencies: WakeWordDependencies = {},
): Promise<LocalWakeWord> {
  const modelDir = await requireModel(config.modelsDir, keywordSpotterModel);
  const load = dependencies.loadEngine ?? loadKeywordSpotterEngine;
  return createWakeWordWithEngine(
    await load(modelDir, config.settings.wakeWord, { nearMiss: options.onNearMiss !== undefined }),
    options,
  );
}

export function createWakeWordWithEngine(
  engine: KeywordSpotterEngine,
  options: WakeWordOptions = {},
): LocalWakeWord {
  const cooldownMs = options.cooldownMs ?? 1500;
  const nearMissIntervalMs = options.nearMissIntervalMs ?? 2000;
  const now = options.now ?? (() => new Date());
  const onHandlerError =
    options.onHandlerError ??
    ((error: unknown) => console.error("A wake word handler failed:", error));
  const devices = new Map<string, { stream: KeywordStream; quietUntil: number }>();
  const lastNearMiss = new Map<string, number>();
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
      const result = device.stream.accept(pcm16ToFloat(audio));
      const at = now();
      if (result.score !== undefined && options.onNearMiss !== undefined) {
        const previous = lastNearMiss.get(deviceId) ?? 0;
        if (at.getTime() - previous >= nearMissIntervalMs) {
          lastNearMiss.set(deviceId, at.getTime());
          try {
            options.onNearMiss({
              deviceId,
              score: result.score,
              ...defined({ phrase: result.phrase }),
              at: at.toISOString(),
            });
          } catch (error) {
            onHandlerError(error);
          }
        }
      }
      if (!result.wake) return;
      if (at.getTime() < device.quietUntil) return;
      device.quietUntil = at.getTime() + cooldownMs;
      notify({ deviceId, at: at.toISOString() });
    },
    forget(deviceId) {
      devices.delete(deviceId);
      lastNearMiss.delete(deviceId);
    },
  };
}

export function wakePhraseKeywords(settings: WakeWordSettings): string {
  return wakePhrases
    .flatMap(({ label, tokens }) =>
      tokens.map((token) => `${token} :${settings.boost} #${settings.threshold} @${label}\n`),
    )
    .join("");
}

function displayPhrase(label: string): string {
  return label.replaceAll("_", " ");
}

function probeThresholds(wakeThreshold: number): number[] {
  return nearMissThresholds.filter((threshold) => threshold < wakeThreshold - 0.005);
}

async function loadKeywordSpotterEngine(
  modelDir: string,
  settings: WakeWordSettings,
  options: SpotterLoadOptions = {},
): Promise<KeywordSpotterEngine> {
  const wake = createSpotter(modelDir, wakePhraseKeywords(settings));
  const probes = (options.nearMiss === true ? probeThresholds(settings.threshold) : []).map(
    (threshold) => ({
      threshold,
      spotter: createSpotter(modelDir, wakePhraseKeywords({ ...settings, threshold })),
    }),
  );
  return {
    createStream() {
      const wakeStream = wake.createStream();
      const probeStreams = probes.map((probe) => ({
        threshold: probe.threshold,
        spotter: probe.spotter,
        stream: probe.spotter.createStream(),
      }));
      return {
        accept(samples) {
          const audio = applyGain(samples, settings.gain);
          const waveform = { samples: audio, sampleRate: 16_000 };
          const wakePhrase = decode(wake, wakeStream, waveform);
          let score: number | undefined;
          let phrase: string | undefined;
          for (const probe of probeStreams) {
            const heard = decode(probe.spotter, probe.stream, waveform);
            if (heard !== undefined) {
              score = probe.threshold;
              phrase = heard;
            }
          }
          if (wakePhrase !== undefined) return { wake: true, phrase: wakePhrase };
          if (score !== undefined) {
            return { wake: false, score, ...defined({ phrase }) };
          }
          return { wake: false };
        },
      };
    },
  };
}

function createSpotter(modelDir: string, keywords: string): SherpaKeywordSpotter {
  const file = (name: string) =>
    join(modelDir, `${name}-epoch-12-avg-2-chunk-16-left-64.int8.onnx`);
  return new (loadSherpa().KeywordSpotter)({
    featConfig: { sampleRate: 16_000, featureDim: 80 },
    modelConfig: {
      transducer: { encoder: file("encoder"), decoder: file("decoder"), joiner: file("joiner") },
      tokens: join(modelDir, "tokens.txt"),
      numThreads: 1,
    },
    keywordsBuf: keywords,
    keywordsBufSize: Buffer.byteLength(keywords),
  });
}

function decode(
  spotter: SherpaKeywordSpotter,
  stream: SherpaOnlineStream,
  waveform: { samples: Float32Array; sampleRate: number },
): string | undefined {
  stream.acceptWaveform(waveform);
  let phrase: string | undefined;
  while (spotter.isReady(stream)) {
    spotter.decode(stream);
    const keyword = spotter.getResult(stream).keyword;
    if (keyword !== "") {
      phrase = displayPhrase(keyword);
      spotter.reset(stream);
    }
  }
  return phrase;
}

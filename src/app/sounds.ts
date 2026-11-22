import { defined } from "../core/defined.js";
import type { EventBus } from "../core/event-bus.js";
import type { FetchLike } from "../core/http.js";
import { installModel, isModelInstalled } from "../core/model-store.js";
import type { AudioSource, DeviceListener } from "../core/providers.js";
import { soundKind, soundKinds } from "../core/sounds.js";
import { errorMessage } from "../core/unknown.js";
import { explainNetworkError } from "../setup/network-error.js";
import type { SpeakingSignal } from "../voice/answer-capture.js";
import { soundTaggerModel } from "../voice/model-catalog.js";
import {
  createSoundWatcher,
  loadSoundTagger,
  type SoundTagger,
  type SoundWatcher,
} from "../voice/sounds.js";
import type { App } from "./app.js";

// Everyday sounds, such as a doorbell or a smoke alarm, heard on every microphone Varys
// follows: the sound tagger, loaded now or fetched in the background on an older setup.

export interface SoundsParts {
  /** The event names to listen for, from `sounds.listen`; every sound Varys knows when unset. */
  listen?: string[];
  modelsDir: string;
  /** What the sound detector downloads with; a stand-in in tests. */
  fetch?: FetchLike;
  bus: Pick<EventBus, "publish">;
  microphones: AudioSource;
  /** Whether Varys is speaking on a device, so its own voice isn't taken for a sound. */
  speaking: Pick<SpeakingSignal, "isSpeaking">;
  print: (line: string) => void;
  warn: (line: string) => void;
  /** The running app, once it is made. */
  app: () => Pick<App, "log" | "waitingFor"> | undefined;
}

export interface Sounds {
  watcher: SoundWatcher;
  /** Whether the sound detector has loaded, so what a microphone hears means something. */
  ready(): boolean;
  /** Hears each watched place's microphone. */
  listener: DeviceListener;
  /** What Varys hears, for the start banner's status line. */
  hears: string[];
}

export async function startSounds(parts: SoundsParts): Promise<Sounds> {
  const { print, warn } = parts;
  const hears: string[] = [];
  let tagger: SoundTagger | undefined;
  const watcher = createSoundWatcher({
    tagger: {
      tag: (samples) => tagger?.tag(samples) ?? [],
      get labels() {
        return tagger?.labels;
      },
    },
    publish: (event) => parts.bus.publish(event),
    speaking: parts.speaking,
    // "Tell me when the microwave beeps": any sound a wait or a routine names.
    wanted: () => parts.app()?.waitingFor() ?? [],
    ...defined({ listen: parts.listen }),
  });
  const listener: DeviceListener = {
    label: "sounds",
    watch: (deviceId) => {
      const stop = parts.microphones.onAudio(deviceId, (audio) => {
        if (tagger !== undefined) watcher.accept(deviceId, audio);
      });
      return () => {
        stop();
        watcher.forget(deviceId);
      };
    },
    close: () => {},
  };
  const listened = parts.listen ?? soundKinds.map((kind) => kind.event);
  const named = listened.map((event) => soundKind(event)?.words.replace(/^an? /, "") ?? event);
  const soundWords =
    named.length > 3 ? `${named.slice(0, 3).join(", ")} and more` : named.join(", ");
  const hearsWords = `hears ${soundWords}`;
  if (await isModelInstalled(parts.modelsDir, soundTaggerModel)) {
    try {
      tagger = await loadSoundTagger(parts.modelsDir);
      hears.push(`sounds: ${soundWords}`);
    } catch (error) {
      warn(`Sound events are off: ${errorMessage(error)}`);
    }
  } else {
    // A Varys set up before sounds existed: fetch the small model now rather than ask for setup.
    print(
      `  Downloading the sound detector (${Math.round(soundTaggerModel.size / 1e6)} MB) in the background…`,
    );
    void installModel(soundTaggerModel, {
      modelsDir: parts.modelsDir,
      ...defined({ fetch: parts.fetch }),
    })
      .then(() => loadSoundTagger(parts.modelsDir))
      .then((loaded) => {
        tagger = loaded;
        const line = `sound detector ready: Varys ${hearsWords}`;
        const app = parts.app();
        if (app === undefined) print(`  ${line}`);
        else app.log(line);
      })
      .catch((error: unknown) => {
        // Setup leaves this model to Varys, so it is the next start that tries again.
        const why = explainNetworkError(error, soundTaggerModel.url);
        const line = `Sound events are off: ${why} (the next \`varys start\` tries again)`;
        const app = parts.app();
        if (app === undefined) warn(line);
        else app.log(line);
      });
  }
  return { watcher, ready: () => tagger !== undefined, listener, hears };
}

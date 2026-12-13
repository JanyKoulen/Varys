import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../src/app/app.js";
import { startVoice, type VoiceParts } from "../../src/app/voice.js";
import type { VoiceChoice } from "../../src/app/voice-setup.js";
import { createConductor } from "../../src/conversation/conductor.js";
import type { Routed } from "../../src/conversation/conversation-router.js";
import { createEventBus } from "../../src/core/event-bus.js";
import { customEvent } from "../../src/core/events.js";
import { parseAppConfig } from "../../src/setup/config.js";
import { unheardSpeech } from "../../src/voice/speech.js";
import type { SpeechDetector } from "../../src/voice/speech-detector.js";
import { createWakeWordWithEngine } from "../../src/voice/wake-word.js";
import { fakeAudioSink, fakeAudioSource, fakeSpeechToText, fakeTextToSpeech } from "../fakes.js";

// `startVoice` wires the wake word, the microphones, speech-to-text and the conversation's
// callbacks together. The parts that need downloaded models are stand-ins here; the wiring
// between them is the real one `varys start` uses.

/** A tenth of a second of microphone audio, marked by its first sample. */
function chunk(mark: number): Int16Array {
  const audio = new Int16Array(1600);
  audio[0] = mark;
  return audio;
}
const wakeMark = 1111;
const speechMark = 2222;

/** A speech detector that ends a stretch of speech on each chunk marked as speech. */
function markedSpeech(): SpeechDetector {
  return {
    speaking: false,
    accept: (samples) =>
      Math.round((samples[0] ?? 0) * 32768) === speechMark ? [{ samples }] : [],
    flush: () => [],
  };
}

/** Waits for `check` to pass, however busy the computer is. */
const eventually = (check: () => void) => vi.waitFor(check, { timeout: 5000, interval: 10 });

describe("startVoice", () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "varys-voice-"));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  function setUp(heard: string[]) {
    const microphones = fakeAudioSource();
    let detectors = 0;
    const bus = createEventBus();
    const routed: string[] = [];
    const calls: string[] = [];
    const said: string[] = [];
    const app = {
      log: () => {},
      record: () => {},
      nameOf: (deviceId: string) => deviceId,
      recent: { digest: () => "" },
      startSpeech: () => {
        const speech = unheardSpeech();
        return {
          ...speech,
          end: (whole?: string) => {
            if (whole !== undefined) said.push(whole);
            speech.end(whole);
          },
        };
      },
      stopSpeaking: () => {},
      sayingOn: () => "",
      saidOn: () => undefined,
      switchboard: { conversationEnded: () => calls.push("conversation ended") },
      afterConversation: (deviceId: string) => calls.push(`after conversation on ${deviceId}`),
      control: { reset: async () => {} },
    } as unknown as App;
    const config = parseAppConfig({});
    const parts: VoiceParts = {
      raw: {},
      env: {},
      paths: { home, models: join(home, "models"), config: join(home, "config.json") },
      // Long enough that the conversation stays open until the test ends it.
      conversation: { ...config.conversation, attention: false, quietSeconds: 30 },
      verbose: false,
      server: {
        microphones,
        speakers: fakeAudioSink(),
        speaking: {
          isSpeaking: () => false,
          duck: () => {},
          quieter: () => {},
          onSpeaking: () => () => {},
        },
        places: { userHeard: (deviceId) => calls.push(`user heard on ${deviceId}`) },
      },
      conductor: createConductor(),
      bus,
      tasks: {
        route: async (words): Promise<Routed> => {
          routed.push(words);
          return { say: "Nothing today." };
        },
        warm: () => calls.push("warm"),
        unsaid: () => {},
        delegate: () => undefined,
      },
      agent: { label: "Test Agent", shortLabel: undefined },
      language: undefined,
      sight: () => undefined,
      app: () => app,
      watcher: () => undefined,
      lessons: () => undefined,
      onStayedQuiet: () => {},
      print: () => {},
      warn: (line) => calls.push(`warn: ${line}`),
      trace: () => {},
    };
    const choice: VoiceChoice = {
      openaiUsable: false,
      liveVoice: false,
      textToSpeech: fakeTextToSpeech(),
      speechToText: fakeSpeechToText(heard),
      localTranscription: true,
      transcribesHere: true,
      status: ["kokoro voice"],
    };
    const dependencies = {
      chooseVoice: async () => choice,
      createWakeWord: async (
        _config: unknown,
        options: Parameters<typeof createWakeWordWithEngine>[1],
      ) =>
        createWakeWordWithEngine(
          {
            createStream: () => ({
              accept: (samples: Float32Array) => ({
                wake: Math.round((samples[0] ?? 0) * 32768) === wakeMark,
              }),
            }),
          },
          options,
        ),
      loadSpeechDetectors: async () => () => {
        detectors += 1;
        return markedSpeech();
      },
    };
    const listening = () => detectors;
    return { parts, dependencies, microphones, bus, routed, calls, said, listening };
  }

  it("opens a conversation on the wake word, hands on what is said and says the answer", async () => {
    const { parts, dependencies, microphones, routed, calls, said, listening } = setUp([
      "What's on my calendar today?",
    ]);
    const voice = await startVoice(parts, dependencies);
    expect(voice.hears).toEqual([
      '"Hey Varys" opens a conversation with Test Agent, without the live voice',
    ]);
    const listener = voice.listener;
    if (listener === undefined) throw new Error("no listener");
    const stop = listener.watch("kitchen-mic");
    microphones.emit("kitchen-mic", chunk(wakeMark));
    expect(calls).toEqual(["warm", "user heard on kitchen-mic"]);
    // Once the conversation listens, the user says what they want.
    await eventually(() => expect(listening()).toBeGreaterThan(0));
    microphones.emit("kitchen-mic", chunk(speechMark));
    await eventually(() => expect(routed).toEqual(["What's on my calendar today?"]));
    await eventually(() => expect(said).toEqual(["Nothing today."]));
    // The conversation ends with the microphone: the switchboard hears it is over.
    stop();
    await eventually(() =>
      expect(calls.slice(2)).toEqual(["conversation ended", "after conversation on kitchen-mic"]),
    );
    listener.close?.();
  });

  it("warms the agent when a light comes on, as someone will likely talk soon", async () => {
    const { parts, dependencies, bus, calls } = setUp([]);
    const voice = await startVoice(parts, dependencies);
    bus.publish(customEvent({ name: "lights_on" }));
    expect(calls).toEqual(["warm"]);
    voice.listener?.close?.();
  });
});

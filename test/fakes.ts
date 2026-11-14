// Stand-ins for Varys's providers (agent, voices, camera, microphone) that tests drive by hand.
import type { Unsubscribe } from "../src/core/event-bus.js";
import { timestampNow } from "../src/core/events.js";
import type {
  Agent,
  AgentReply,
  AgentRequest,
  AudioChunk,
  AudioSink,
  AudioSource,
  AudioStream,
  FrameSource,
  HandOff,
  JpegBytes,
  LiveConversation,
  LiveSession,
  Pcm16Mono16k,
  PersonDetection,
  PersonDetector,
  SpeechToText,
  TextToSpeech,
  VoiceProfile,
  WakeDetection,
  WakeWord,
} from "../src/core/providers.js";

// In-memory providers for tests. They never touch devices, the network or real agent CLIs.

export function fakeSpeechToText(transcripts: readonly string[] = []) {
  const heard: Pcm16Mono16k[] = [];
  const queue = [...transcripts];
  const provider: SpeechToText = {
    async transcribe(audio) {
      heard.push(audio);
      return queue.shift() ?? "";
    },
  };
  return { ...provider, heard };
}

export async function* audioStreamOf(chunks: readonly AudioChunk[]): AudioStream {
  yield* chunks;
}

export function silence(samples: number, sampleRate = 24_000): AudioChunk {
  return { sampleRate, channels: 1, samples: new Int16Array(samples) };
}

export function fakeTextToSpeech() {
  const spoken: { text: string; voice?: string }[] = [];
  const provider: TextToSpeech = {
    async synthesize(text, voice) {
      spoken.push(voice === undefined ? { text } : { text, voice });
      return audioStreamOf([silence(text.length * 100)]);
    },
  };
  return { ...provider, spoken };
}

export function fakeWakeWord() {
  const handlers = new Set<(wake: WakeDetection) => void>();
  const provider: WakeWord = {
    onWake(handler): Unsubscribe {
      const entry = (wake: WakeDetection) => handler(wake);
      handlers.add(entry);
      return () => {
        handlers.delete(entry);
      };
    },
  };
  return {
    ...provider,
    wake(deviceId: string, at = timestampNow()) {
      for (const handler of [...handlers]) {
        handler({ deviceId, at });
      }
    },
  };
}

export interface FakeLiveSession extends LiveSession {
  profile: VoiceProfile;
  handOff: HandOff;
  closed: boolean;
}

export function fakeLiveConversation() {
  const sessions: FakeLiveSession[] = [];
  const provider: LiveConversation = {
    start(profile, handOff) {
      let end = () => {};
      const ended = new Promise<void>((resolve) => {
        end = resolve;
      });
      const session: FakeLiveSession = {
        profile,
        handOff,
        closed: false,
        ended,
        async close() {
          session.closed = true;
          end();
        },
      };
      sessions.push(session);
      return session;
    },
  };
  return { ...provider, sessions };
}

export function fakePersonDetector(results: readonly PersonDetection[] = []) {
  const frames: JpegBytes[] = [];
  const queue = [...results];
  const provider: PersonDetector = {
    async detect(frame) {
      frames.push(frame);
      return queue.shift() ?? { person: false, score: 0 };
    },
  };
  return { ...provider, frames };
}

export function fakeFrameSource(initial: Record<string, JpegBytes> = {}) {
  const frames = new Map(Object.entries(initial));
  const provider: FrameSource = {
    async latestFrame(deviceId) {
      const frame = frames.get(deviceId);
      if (frame === undefined) {
        throw new Error(`no frame from device ${deviceId}`);
      }
      return frame;
    },
  };
  return {
    ...provider,
    setFrame(deviceId: string, frame: JpegBytes) {
      frames.set(deviceId, frame);
    },
  };
}

export function fakeAudioSource() {
  const handlers = new Map<string, Set<(audio: Pcm16Mono16k) => void>>();
  const provider: AudioSource = {
    onAudio(deviceId, handler): Unsubscribe {
      const entry = (audio: Pcm16Mono16k) => handler(audio);
      let forDevice = handlers.get(deviceId);
      if (forDevice === undefined) {
        forDevice = new Set();
        handlers.set(deviceId, forDevice);
      }
      forDevice.add(entry);
      return () => {
        forDevice.delete(entry);
      };
    },
  };
  return {
    ...provider,
    /** Delivers audio as if the device's microphone had just sent it. */
    emit(deviceId: string, audio: Pcm16Mono16k) {
      for (const handler of [...(handlers.get(deviceId) ?? [])]) {
        handler(audio);
      }
    },
  };
}

export function fakeAudioSink() {
  const played: { deviceId: string; chunks: AudioChunk[] }[] = [];
  const provider: AudioSink = {
    async play(deviceId, audio) {
      const chunks: AudioChunk[] = [];
      for await (const chunk of audio) {
        chunks.push(chunk);
      }
      played.push({ deviceId, chunks });
    },
  };
  return { ...provider, played };
}

export function fakeAgent(
  reply: AgentReply | ((request: AgentRequest) => AgentReply | Promise<AgentReply>) = {
    ok: true,
    spoken: "",
  },
  name = "fake",
) {
  const requests: AgentRequest[] = [];
  const provider: Agent = {
    name,
    async available() {
      return { ok: true };
    },
    async run(request) {
      requests.push(request);
      return typeof reply === "function" ? reply(request) : reply;
    },
  };
  return { ...provider, requests };
}

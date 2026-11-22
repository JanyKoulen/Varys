import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Routed, RouteState, TaskRun } from "../conversation/conversation-router.js";
import { defined } from "../core/defined.js";
import { removeFilesBefore } from "../core/files.js";
import type { Pcm16Mono16k } from "../core/providers.js";
import { errorCode, errorMessage, isRecord } from "../core/unknown.js";
import type { Ears } from "../voice/hearing.js";
import type { ConnectLiveSocket, LiveSocket } from "../voice/live-conversation/openai.js";
import type { VoiceCheck } from "../voice/your-voice.js";
import { audioEvents, type TapeEntry, type TapeStart, tapeLine, tapeVersion } from "./tape.js";

// Records a tape of this run (see src/recording/tape.ts) on this computer only, so a
// conversation that went wrong can be played again in the tests. It wraps the parts that meet
// the outside world, where they are wired together, and changes nothing they do.

export interface TapeRecorderOptions {
  /** Where tapes go, e.g. ~/.varys/tapes. */
  dir: string;
  /** What the tape's first line says, asked when the first thing is recorded. */
  start: () => Omit<TapeStart, "t" | "kind" | "v" | "at">;
  keepDays?: number;
  now?: () => number;
  date?: () => Date;
  /**
   * Told once when the tape can't be written, e.g. on a full disk. Recording tries again a
   * minute later, and is told again only once it worked in between.
   */
  onError?: (message: string) => void;
}

/** Claude handing a request on to a project, in a new chat named `name` if one is started. */
type HandOff = (
  project: string,
  request: string,
  sameChat?: boolean,
  name?: string,
) => Promise<string>;

export interface TapeRecorder {
  /** Today's tape file, once something has been recorded. */
  readonly path: string | undefined;
  /** Records every event to and from the live voice, with its audio left out. */
  live(connect: ConnectLiveSocket): ConnectLiveSocket;
  /** Records the stretches of speech each device's speech detector hears. */
  ears(make: (deviceId: string) => Ears): (deviceId: string) => Ears;
  /** Records how alike each voice checked was to the user's. */
  voice<V extends VoiceCheck>(check: V): V;
  wake(deviceId: string): void;
  /** Records what speech-to-text made of the audio. */
  transcribe(
    transcribe: (audio: Pcm16Mono16k) => Promise<string>,
  ): (audio: Pcm16Mono16k) => Promise<string>;
  /** Records where the user's words went, and Claude's answer. */
  route(
    route: (words: string, state: RouteState) => Promise<Routed>,
  ): (words: string, state: RouteState) => Promise<Routed>;
  /** Records Claude handing a request on to a project. */
  handOff(handOff: HandOff): HandOff;
  /** Writes what is still open, e.g. a stretch of speech, when Varys stops. */
  close(): void;
}

const prefix = "tape-";
const suffix = ".jsonl";
/** Speech with a gap shorter than this is one stretch. */
const stretchGapMs = 300;
/** Audio events this close together are one run on the tape. */
const audioGapMs = 500;
/** ...up to this long, so a long run isn't held back. */
const maxAudioRunMs = 5000;
const sampleRate = 16_000;
/** How long recording waits after a failed write before it tries again. */
const retryMs = 60_000;

function stamp(date: Date): string {
  const two = (value: number) => String(value).padStart(2, "0");
  return (
    `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}` +
    `-${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`
  );
}

/** How long base64 PCM16 audio at 16 kHz plays. */
function audioMs(base64: unknown): number {
  if (typeof base64 !== "string") return 0;
  return Math.round(Buffer.byteLength(base64, "base64") / 2 / (sampleRate / 1000));
}

/**
 * What goes on the tape of an event to or from the live voice: without its audio, and without
 * the instructions a session starts with, which carry the user's profile and recent events.
 */
function taped(event: Record<string, unknown>): Record<string, unknown> {
  const { event_id: _id, ...rest } = event;
  if (rest.type === "session.start" && isRecord(rest.session)) {
    const { instructions: _instructions, input: _input, ...session } = rest.session;
    return { ...rest, session };
  }
  return rest;
}

export function createTapeRecorder(options: TapeRecorderOptions): TapeRecorder {
  const now = options.now ?? Date.now;
  const date = options.date ?? (() => new Date());
  const keepDays = options.keepDays ?? 7;
  const startedAt = now();
  let path: string | undefined;
  /** The local day `path` is for: a new tape starts each day, so old ones can go. */
  let pathDay = "";
  /** When writing last failed, while it hasn't worked since. */
  let failedAt: number | undefined;
  let sessions = 0;
  /** What is still open, written when it ends or the tape closes. */
  const open = new Set<() => void>();

  /** Starts a tape file, which says first when recording began: times on it count from then. */
  const begin = () => {
    mkdirSync(options.dir, { recursive: true, mode: 0o700 });
    prune();
    const begun = date();
    const file = join(options.dir, `${prefix}${stamp(begun)}${suffix}`);
    const start: TapeStart = {
      ...options.start(),
      t: 0,
      kind: "tape",
      v: tapeVersion,
      at: new Date(begun.getTime() - (now() - startedAt)).toISOString(),
    };
    appendFileSync(file, `${tapeLine(start)}\n`, { mode: 0o600 });
    path = file;
    pathDay = stamp(begun).slice(0, 10);
  };

  const write = (entry: TapeEntry) => {
    const time = now();
    if (failedAt !== undefined && Math.abs(time - failedAt) < retryMs) return;
    try {
      // Varys runs for weeks: each day gets its own tape, so a week's are kept, not all.
      if (path === undefined || stamp(date()).slice(0, 10) !== pathDay) begin();
      try {
        appendFileSync(path ?? "", `${tapeLine(entry)}\n`);
      } catch (error) {
        // The folder went away, e.g. the user cleared the tapes: a new tape starts.
        if (errorCode(error) !== "ENOENT") throw error;
        begin();
        appendFileSync(path ?? "", `${tapeLine(entry)}\n`);
      }
      failedAt = undefined;
    } catch (error) {
      path = undefined;
      if (failedAt === undefined) options.onError?.(errorMessage(error));
      failedAt = time;
    }
  };
  const at = () => now() - startedAt;

  /** Deletes tapes older than `keepDays`. */
  const prune = () => {
    const oldest = date();
    oldest.setDate(oldest.getDate() - keepDays + 1);
    oldest.setHours(0, 0, 0, 0);
    const cutoff = `${prefix}${stamp(oldest)}${suffix}`;
    removeFilesBefore(options.dir, { prefix, suffix }, cutoff);
  };

  const live = (connect: ConnectLiveSocket): ConnectLiveSocket => {
    return (url, headers) => {
      sessions += 1;
      const session = sessions;
      /** A run of audio events one way, written as one entry. */
      const runs = new Map<"sent" | "got", { t: number; last: number; ms: number; type: string }>();
      const flushRun = (dir: "sent" | "got") => {
        const run = runs.get(dir);
        if (run === undefined) return;
        runs.delete(dir);
        write({ t: run.t, kind: "live", session, dir, event: { type: run.type, ms: run.ms } });
      };
      const flushAll = () => {
        flushRun("sent");
        flushRun("got");
      };
      open.add(flushAll);
      const record = (dir: "sent" | "got", text: string) => {
        let event: unknown;
        try {
          event = JSON.parse(text);
        } catch {
          return;
        }
        if (!isRecord(event) || typeof event.type !== "string") return;
        const t = at();
        if (audioEvents.has(event.type)) {
          const ms = audioMs(dir === "sent" ? event.audio : event.delta);
          const run = runs.get(dir);
          if (
            run !== undefined &&
            run.type === event.type &&
            t - run.last <= audioGapMs &&
            t - run.t < maxAudioRunMs
          ) {
            run.ms += ms;
            run.last = t;
            return;
          }
          flushRun(dir);
          runs.set(dir, { t, last: t, ms, type: event.type });
          return;
        }
        // Everything else between two runs of audio comes after the first of them.
        flushAll();
        write({ t, kind: "live", session, dir, event: taped(event) });
      };

      const inner = connect(url, headers);
      const socket: LiveSocket = {
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send(text) {
          record("sent", text);
          inner.send(text);
        },
        close() {
          flushAll();
          open.delete(flushAll);
          inner.close();
        },
      };
      inner.onopen = () => socket.onopen?.();
      inner.onmessage = (text) => {
        record("got", text);
        socket.onmessage?.(text);
      };
      inner.onclose = () => {
        flushAll();
        open.delete(flushAll);
        socket.onclose?.();
      };
      inner.onerror = (error) => socket.onerror?.(error);
      return socket;
    };
  };

  const ears = (make: (deviceId: string) => Ears) => (deviceId: string) => {
    const inner = make(deviceId);
    let stretch: { from: number; to: number; db: number } | undefined;
    const end = () => {
      if (stretch === undefined) return;
      const ended = stretch;
      stretch = undefined;
      write({
        t: ended.from,
        kind: "speech",
        device: deviceId,
        ms: Math.max(1, ended.to - ended.from),
        db: Math.round(ended.db),
      });
    };
    open.add(end);
    const wrapped: Ears = (audio) => {
      const heard = inner(audio);
      const t = at();
      const from = Math.max(0, t - Math.round(audio.length / (sampleRate / 1000)));
      // A gap ends a stretch, whether silence filled it or no audio came at all.
      if (stretch !== undefined && from - stretch.to > stretchGapMs) end();
      if (heard.speech) {
        if (stretch === undefined) stretch = { from, to: t, db: heard.levelDb };
        stretch.to = t;
        stretch.db = Math.max(stretch.db, heard.levelDb);
      }
      return heard;
    };
    return wrapped;
  };

  return {
    get path() {
      return path;
    },
    live,
    ears,
    voice(check) {
      const score = check.score.bind(check);
      return Object.assign(Object.create(check) as typeof check, {
        score(speech: Pcm16Mono16k[]) {
          const result = score(speech);
          write({ t: at(), kind: "voice", score: Math.round(result * 1000) / 1000 });
          return result;
        },
      });
    },
    wake(deviceId) {
      write({ t: at(), kind: "wake", device: deviceId });
    },
    transcribe(transcribe) {
      return async (audio) => {
        const t = at();
        const text = await transcribe(audio);
        write({
          t,
          kind: "transcribed",
          ms: Math.round(audio.length / (sampleRate / 1000)),
          text,
        });
        return text;
      };
    },
    route(route) {
      return async (words, state) => {
        const t = at();
        const routed = await route(words, state);
        if ("say" in routed) {
          write({ t, kind: "routed", words, to: "say", say: routed.say });
          return routed;
        }
        if ("stop" in routed) {
          write({ t, kind: "routed", words, to: "stop" });
          return routed;
        }
        write({ t, kind: "routed", words, to: "answer" });
        const run: TaskRun = async (onText, signal, onTool) => {
          const begun = at();
          let firstMs: number | undefined;
          let text = "";
          const done = (answer: string) =>
            write({
              t: begun,
              kind: "answer",
              words,
              ...defined({ firstMs }),
              ms: at() - begun,
              text: answer || text,
              cancelled: signal.aborted,
            });
          try {
            const answer = await routed.answer(
              (piece) => {
                firstMs ??= at() - begun;
                text += piece;
                onText(piece);
              },
              signal,
              onTool,
            );
            done(answer);
            return answer;
          } catch (error) {
            done("");
            throw error;
          }
        };
        return { ...routed, answer: run };
      };
    },
    handOff(handOff) {
      return async (project, request, sameChat, name) => {
        write({ t: at(), kind: "handoff", project, request, sameChat: sameChat === true });
        return handOff(project, request, sameChat, name);
      };
    },
    close() {
      for (const flush of [...open]) flush();
      open.clear();
    },
  };
}

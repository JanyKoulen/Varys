import type { Tape, TapeLive } from "../../src/recording/tape.js";
import type { ConnectLiveSocket, LiveSocket } from "../../src/voice/live-conversation/openai.js";
import type { ScriptedLiveSession } from "./gpt-live.js";
import { type Sounds, wordMs, wordsOf } from "./sounds.js";

// The live voice played back from a tape: what it heard, when it handed on and what it said on
// its own happen when they happened on the tape, to whichever session Varys has open then.
// What Varys asks of it (opening, closing, saying something) it answers as it answered on the
// tape, after the same delay, with whatever Varys asks now. So a change to Varys meets the
// live voice's real habits: silence, late hand-offs, sentences cut in odd places.

const sampleRate = 16_000;
const tellPrefix = /^Say this to .+? now, keeping its meaning: /;
const exactPrefix = /^Say exactly this to .+?, and nothing else: /;
/** Output this far apart is two things said, not one. */
const utteranceGapMs = 1000;
/** How long after Varys asked it the live voice can start saying it, at most. */
const reactionWindowMs = 8000;
/** Words heard this long after the last ones start a new turn. */
const newTurnMs = 1500;

/** Something the live voice did on its own on the tape, played at the same moment. */
interface Cue {
  t: number;
  /** An event as it came, e.g. what it heard or a hand-off. */
  event?: Record<string, unknown>;
  /** Or something it said, word by word over `ms`. */
  say?: { text: string; ms: number };
}

/** How the live voice answered Varys on the tape. */
export interface LiveHabits {
  /** From opening a session until it could speak, per session in order. */
  startMs: number[];
  /** From Varys asking it to say something until it started, typically. */
  reactMs: number;
  /** How long it took per word. */
  perWordMs: number;
  /** From Varys closing a session until it confirmed. */
  closeMs: number;
}

export interface ReplayLive {
  connect: ConnectLiveSocket;
  /** Each session Varys opened in the replay, with what it heard, was told and said. */
  sessions: ScriptedLiveSession[];
  /** When the live voice did something on the tape while Varys had no session open now. */
  missed: number[];
  habits: LiveHabits;
}

function toBase64(samples: Int16Array): string {
  return Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength).toString("base64");
}

function words(text: string): string[] {
  return wordsOf(text.toLowerCase().replace(/[^\p{L}\p{N}' ]+/gu, " "));
}

/** How many of `said`'s words are in `asked`, as a share of `said`'s words. */
export function overlap(said: string, asked: string): number {
  const saidWords = words(said);
  if (saidWords.length === 0) return 0;
  const askedWords = new Set(words(asked));
  return saidWords.filter((word) => askedWords.has(word)).length / saidWords.length;
}

function median(values: number[], fallback: number): number {
  if (values.length === 0) return fallback;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? fallback;
}

/** What Varys asked the live voice to say, without the instruction around it. */
function askedToSay(content: string): string {
  const said = content.replace(tellPrefix, "").replace(exactPrefix, "");
  return said.includes("Say only: ") ? (said.split("Say only: ")[1] ?? said) : said;
}

/** Reads the tape's live voice: its own cues and its habits. */
export function readLive(tape: Tape): { cues: Cue[]; habits: LiveHabits } {
  const bySession = new Map<number, TapeLive[]>();
  for (const entry of tape.entries) {
    if (entry.kind !== "live") continue;
    const list = bySession.get(entry.session) ?? [];
    list.push(entry);
    bySession.set(entry.session, list);
  }
  const cues: Cue[] = [];
  const startMs: number[] = [];
  const reactions: number[] = [];
  const perWord: number[] = [];
  const closes: number[] = [];

  for (const session of [...bySession.keys()].sort((a, b) => a - b)) {
    const entries = bySession.get(session) ?? [];
    let startSent: number | undefined;
    let closeSent: number | undefined;
    /** What Varys asked it to say and hasn't been said yet. */
    const asks: Array<{ t: number; text: string }> = [];
    let utterance: { t: number; last: number; text: string; audioMs: number } | undefined;

    const endUtterance = () => {
      if (utterance === undefined) return;
      const said = utterance;
      utterance = undefined;
      const count = wordsOf(said.text).length;
      const ms = Math.max(said.audioMs, said.last - said.t, count * 100);
      if (count > 0) perWord.push(ms / count);
      const ask = asks.findIndex(
        (asked) => said.t - asked.t <= reactionWindowMs && overlap(said.text, asked.text) >= 0.5,
      );
      if (ask >= 0) {
        // Said because Varys asked: the replay says what Varys asks now instead.
        reactions.push(said.t - (asks[ask]?.t ?? said.t));
        asks.splice(0, ask + 1);
        return;
      }
      if (said.text.trim() !== "") cues.push({ t: said.t, say: { text: said.text.trim(), ms } });
    };

    for (const entry of entries) {
      const type = String(entry.event.type);
      if (entry.dir === "sent") {
        if (type === "session.start") startSent = entry.t;
        else if (type === "session.close") closeSent = entry.t;
        else if (type === "session.commentary.append") {
          asks.push({ t: entry.t, text: askedToSay(String(entry.event.content ?? "")) });
        }
        continue;
      }
      if (type === "session.output_transcript.delta" || type === "session.output_audio.delta") {
        if (utterance !== undefined && entry.t - utterance.last > utteranceGapMs) endUtterance();
        utterance ??= { t: entry.t, last: entry.t, text: "", audioMs: 0 };
        utterance.last = entry.t;
        if (type === "session.output_transcript.delta") {
          utterance.text += String(entry.event.delta ?? "");
        } else {
          utterance.audioMs += Number(entry.event.ms ?? 0);
        }
        continue;
      }
      endUtterance();
      if (type === "session.started") {
        if (startSent !== undefined) startMs.push(entry.t - startSent);
        continue;
      }
      if (type === "session.closed" && closeSent !== undefined) {
        closes.push(entry.t - closeSent);
        continue;
      }
      // What it heard, its hand-offs, errors, and closing on its own.
      cues.push({ t: entry.t, event: entry.event });
    }
    endUtterance();
  }
  cues.sort((a, b) => a.t - b.t);
  return {
    cues,
    habits: {
      startMs,
      reactMs: median(reactions, 600),
      perWordMs: median(perWord, wordMs),
      closeMs: median(closes, 100),
    },
  };
}

/**
 * The tape's live voice behind the real client. Create it on the scene's clock, when the tape
 * starts: its cues are timed from then.
 */
export function createReplayLive(tape: Tape, sounds: Sounds): ReplayLive {
  const { cues, habits } = readLive(tape);
  const sessions: ScriptedLiveSession[] = [];
  const missed: number[] = [];
  /** The sessions Varys has open, newest last. */
  const open: Array<{
    emit: (event: Record<string, unknown>) => void;
    speak: (text: string, perWordMs: number) => void;
    heard: (text: string) => void;
  }> = [];

  for (const cue of cues) {
    setTimeout(() => {
      const session = open.at(-1);
      if (session === undefined) {
        missed.push(cue.t);
        return;
      }
      if (cue.say !== undefined) {
        session.speak(cue.say.text, cue.say.ms / Math.max(1, wordsOf(cue.say.text).length));
        return;
      }
      const event = cue.event ?? {};
      if (event.type === "session.input_transcript.delta") session.heard(String(event.delta ?? ""));
      session.emit(event);
    }, cue.t);
  }

  const connect: ConnectLiveSocket = () => {
    const record: ScriptedLiveSession = {
      heard: [],
      told: [],
      results: [],
      notes: [],
      said: [],
      closed: false,
    };
    const index = sessions.length;
    sessions.push(record);
    let speaking = Promise.resolve();
    /** Goes up each time the user starts a turn: like the real service, that cuts off a reply. */
    let turns = 0;
    let lastHeardAt = Number.NEGATIVE_INFINITY;
    let spokeSince = false;

    const emit = (event: Record<string, unknown>) => {
      if (!record.closed) socket.onmessage?.(JSON.stringify(event));
    };

    const speak = (text: string, perWordMs: number) => {
      const during = turns;
      speaking = speaking.then(async () => {
        if (record.closed) return;
        record.said.push(text);
        const { samples } = sounds.make("live", text, sampleRate);
        const all = wordsOf(text);
        const perWord = Math.floor(samples.length / Math.max(1, all.length));
        for (const [i, word] of all.entries()) {
          if (turns !== during) return;
          spokeSince = true;
          emit({ type: "session.output_transcript.delta", delta: i === 0 ? word : ` ${word}` });
          const piece = samples.subarray(i * perWord, (i + 1) * perWord);
          emit({ type: "session.output_audio.delta", delta: toBase64(piece) });
          await new Promise((resolve) => setTimeout(resolve, perWordMs * 0.8));
        }
      });
    };

    const entry = {
      emit,
      speak,
      heard(text: string) {
        // Words after it spoke, or after a pause, are a new turn: what it was saying stops.
        const now = Date.now();
        const last = record.heard.length - 1;
        if (last < 0 || spokeSince || now - lastHeardAt > newTurnMs) {
          turns += 1;
          record.heard.push(text.trim());
        } else record.heard[last] = `${record.heard[last] ?? ""}${text}`;
        lastHeardAt = now;
        spokeSince = false;
      },
    };
    const said = (text: string) => {
      setTimeout(() => speak(text, habits.perWordMs), habits.reactMs);
    };

    const socket: LiveSocket = {
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send(text) {
        const event = JSON.parse(text) as Record<string, unknown>;
        switch (event.type) {
          case "session.start":
            setTimeout(() => emit({ type: "session.started" }), habits.startMs[index] ?? 800);
            open.push(entry);
            return;
          case "session.input_audio.append":
            return;
          case "session.commentary.append": {
            const content = String(event.content);
            if (event.delegation_id === null) record.told.push(content);
            else record.results.push(content);
            said(askedToSay(content));
            return;
          }
          case "session.thinking.append":
            if (event.delegation_id === null) record.notes.push(String(event.content));
            else record.results.push(String(event.content));
            return;
          case "session.close":
            setTimeout(
              () => emit({ type: "session.closed", reason: "close_requested" }),
              habits.closeMs,
            );
            return;
        }
      },
      close() {
        record.closed = true;
        const at = open.indexOf(entry);
        if (at >= 0) open.splice(at, 1);
      },
    };
    setTimeout(() => socket.onopen?.(), 0);
    return socket;
  };

  return { connect, sessions, missed, habits };
}

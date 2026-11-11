import type { ConnectLiveSocket, LiveSocket } from "../../src/voice/live-conversation/openai.js";
import { type Sound, type Sounds, wordMs, wordsOf } from "./sounds.js";

/** What the scripted model does after hearing the user out. */
export interface LiveTurn {
  /** Said right away, e.g. "On it." */
  say?: string;
  /** Hands the request to the coding agent, as GPT-Live's delegation does. */
  handOff?: boolean;
  /** Hands it on only this long after the turn ended, as GPT-Live sometimes does. */
  handOffAfterMs?: number;
}

/** Decides the model's reply to what the user just said. */
export type LiveBrain = (heard: string) => LiveTurn;

export interface ScriptedLiveOptions {
  /** From the socket opening until the session can speak. */
  connectMs?: number;
  /** Silence that ends the user's turn, like server-side voice activity detection. */
  endOfTurnMs?: number;
}

export interface ScriptedLiveSession {
  /** Everything the user said that the model heard, one entry per turn. */
  heard: string[];
  /** Messages Varys asked the model to say, e.g. an agent's question. */
  told: string[];
  /** What Varys sent back for a hand-off, to say or as background. */
  results: string[];
  /** Background Varys gave the model, never said, e.g. what Claude told the user. */
  notes: string[];
  /** What the model said out loud. */
  said: string[];
  closed: boolean;
}

const sampleRate = 16_000;
const tellPrefix = /^Say this to .+? now, keeping its meaning: /;
const exactPrefix = /^Say exactly this to .+?, and nothing else: /;

function toBase64(samples: Int16Array): string {
  return Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength).toString("base64");
}

function fromBase64(text: string): Int16Array {
  const bytes = Buffer.from(text, "base64");
  const samples = new Int16Array(bytes.byteLength / 2);
  for (let i = 0; i < samples.length; i++) samples[i] = bytes.readInt16LE(i * 2);
  return samples;
}

/**
 * A stand-in for OpenAI GPT-Live behind the real client in src/voice/live-conversation. It
 * hears the microphone audio Varys forwards, ends the user's turn after a short silence,
 * replies or hands off as the scene's brain decides, and says whatever Varys tells it, one
 * utterance at a time with transcript and audio deltas paced like speech.
 */
export function createScriptedLive(
  sounds: Sounds,
  brain: LiveBrain,
  options: ScriptedLiveOptions = {},
) {
  const connectMs = options.connectMs ?? 800;
  const endOfTurnMs = options.endOfTurnMs ?? 500;
  const sessions: ScriptedLiveSession[] = [];

  const connect: ConnectLiveSocket = () => {
    const record: ScriptedLiveSession = {
      heard: [],
      told: [],
      results: [],
      notes: [],
      said: [],
      closed: false,
    };
    sessions.push(record);
    let turn: Sound[] = [];
    let endOfTurn: NodeJS.Timeout | undefined;
    let speaking = Promise.resolve();
    /** Goes up each time the user finishes a turn: like the real service, that cuts off a reply. */
    let turns = 0;
    let delegations = 0;

    const emit = (event: Record<string, unknown>) => {
      if (!record.closed) socket.onmessage?.(JSON.stringify(event));
    };

    const speak = (text: string) => {
      const during = turns;
      speaking = speaking.then(async () => {
        if (record.closed) return;
        record.said.push(text);
        const { samples } = sounds.make("live", text, sampleRate);
        const perWord = (sampleRate * wordMs) / 1000;
        for (const [index, word] of wordsOf(text).entries()) {
          if (turns !== during) return;
          emit({ type: "session.output_transcript.delta", delta: index === 0 ? word : ` ${word}` });
          const piece = samples.subarray(index * perWord, (index + 1) * perWord);
          emit({ type: "session.output_audio.delta", delta: toBase64(piece) });
          // Audio arrives a little faster than it plays, as it does from the real service.
          await new Promise((resolve) => setTimeout(resolve, wordMs * 0.8));
        }
      });
    };

    const finishTurn = () => {
      endOfTurn = undefined;
      const text = turn.map((sound) => sound.text).join(" ");
      turn = [];
      turns += 1;
      record.heard.push(text);
      for (const [index, word] of wordsOf(text).entries()) {
        emit({ type: "session.input_transcript.delta", delta: index === 0 ? word : ` ${word}` });
      }
      const reply = brain(text);
      if (reply.say !== undefined) speak(reply.say);
      if (reply.handOff === true) {
        const delegate = () => {
          delegations += 1;
          emit({
            type: "session.delegation.created",
            delegation: { id: `delegation-${delegations}`, target: "client" },
          });
        };
        if (reply.handOffAfterMs === undefined) delegate();
        else setTimeout(delegate, reply.handOffAfterMs);
      }
    };

    const hear = (samples: Int16Array) => {
      for (const run of sounds.runs(samples)) {
        if (run.sound !== undefined && !turn.includes(run.sound)) turn.push(run.sound);
      }
      clearTimeout(endOfTurn);
      endOfTurn = setTimeout(finishTurn, endOfTurnMs);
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
            setTimeout(() => emit({ type: "session.started" }), connectMs);
            return;
          case "session.input_audio.append":
            hear(fromBase64(String(event.audio)));
            return;
          case "session.commentary.append": {
            const content = String(event.content);
            if (event.delegation_id === null) {
              record.told.push(content);
              const said = content.replace(tellPrefix, "");
              speak(said.includes("Say only: ") ? (said.split("Say only: ")[1] ?? said) : said);
            } else {
              record.results.push(content);
              // Varys's own reply, word for word.
              speak(content.replace(exactPrefix, ""));
            }
            return;
          }
          case "session.thinking.append": {
            const content = String(event.content);
            if (event.delegation_id === null) {
              record.notes.push(content);
              // As GPT-Live did on the Mac: told what was just said out loud, it says it again.
              const quoted = /out loud[^:]*: "(.*)"$/s.exec(content)?.[1];
              if (quoted !== undefined) speak(`Claude says ${quoted}`);
            } else record.results.push(content);
            return;
          }
          case "session.close":
            setTimeout(() => emit({ type: "session.closed", reason: "close_requested" }), 100);
            return;
        }
      },
      close() {
        clearTimeout(endOfTurn);
        record.closed = true;
      },
    };
    setTimeout(() => socket.onopen?.(), 0);
    return socket;
  };

  return { connect, sessions };
}

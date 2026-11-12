import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseTape,
  type Tape,
  type TapeAnswer,
  type TapeHandOff,
  tapeEnd,
} from "../../src/recording/tape.js";
import { closeMinDb } from "../../src/voice/attention.js";
import { startsWithWakePhrase, withoutWakePhrase } from "../../src/voice/wake-phrase.js";
import { voiceThreshold } from "../../src/voice/your-voice.js";
import type { AgentScript } from "./agent.js";
import { createReplayLive, overlap, type ReplayLive } from "./replay-live.js";
import { createSim, type Sim, type SimOptions } from "./sim.js";
import { wordMs, wordsOf } from "./sounds.js";

// Plays a tape (src/recording/tape.ts) in the sim: what the microphone heard is said again at
// the same moments, by the user or by someone else (a TV, a guest), the live voice does what it
// did on the tape, and Claude takes as long as it took and answers as it answered. Then the
// report says how Varys did with it now.

/** Something said near a device, as the tape tells it. */
export interface ReplaySound {
  at: number;
  ms: number;
  device: string;
  /** The user, close and in their voice, or someone else: a TV, music, a guest. */
  who: "user" | "other";
  db: number;
  text: string;
}

/** Speech no stretch on the tape held: as loud as the user talking close to a device. */
const closeDb = -20;
/** Live transcripts come in while the user talks and up to this long after. */
const transcriptLagMs = 1500;
/** "Hey Varys" takes about this long. */
const wakeMs = 700;
/** How much longer than it ran Claude takes over an answer called off on the tape. */
const cancelledExtraMs = 10_000;
/** How long a replay waits after the tape for Claude to finish, at most. */
const maxWorkMs = 120_000;
/** The shortest stretch kept when two would overlap. */
const minSoundMs = 100;
/** Varys takes a microphone's audio in pieces this long (src/sensors/call-audio.ts). */
const micPieceMs = 100;

/** Words with their stretch of time, from the live voice or Varys's own speech-to-text. */
interface Piece {
  from: number;
  to: number;
  text: string;
  live: boolean;
}

/** What the live voice heard, as turns: a reply in between or a pause starts the next one. */
function heardPieces(tape: Tape): Piece[] {
  const pieces: Piece[] = [];
  let current: Piece | undefined;
  for (const entry of tape.entries) {
    if (entry.kind !== "live" || entry.dir !== "got") continue;
    const type = entry.event.type;
    if (type === "session.output_transcript.delta") {
      current = undefined;
      continue;
    }
    if (type !== "session.input_transcript.delta") continue;
    const delta = String(entry.event.delta ?? "");
    if (current !== undefined && entry.t - current.to <= transcriptLagMs) {
      current.text += delta;
      current.to = entry.t;
      continue;
    }
    current = { from: entry.t, to: entry.t, text: delta, live: true };
    pieces.push(current);
  }
  return pieces.filter((piece) => piece.text.trim() !== "");
}

/**
 * What was said, when, by whom and how loud, from a tape: the stretches of speech the
 * microphone heard, with the words the live voice or speech-to-text made of them, and "Hey
 * Varys" where the wake word fired. Never two at once on one device.
 */
export function soundsOf(tape: Tape): ReplaySound[] {
  const firstDevice =
    tape.start.devices?.[0]?.id ??
    tape.entries.find((entry) => entry.kind === "speech" || entry.kind === "wake")?.device ??
    "phone";
  const stretches = tape.entries.flatMap((entry) =>
    entry.kind === "speech" ? [{ ...entry, end: entry.t + entry.ms }] : [],
  );

  // How much each stretch sounded like the user: the check comes once a stretch has ended.
  const scores = new Map<(typeof stretches)[number], number>();
  for (const entry of tape.entries) {
    if (entry.kind !== "voice") continue;
    const ended = stretches.filter((s) => s.end <= entry.t + 500 && s.end >= entry.t - 3000);
    const nearest = ended.at(-1);
    if (nearest !== undefined) scores.set(nearest, entry.score);
  }
  const whoOf = (stretch: (typeof stretches)[number]): ReplaySound["who"] => {
    if (stretch.who !== undefined) return stretch.who;
    const score = scores.get(stretch);
    if (score !== undefined) return score >= voiceThreshold ? "user" : "other";
    // Without a voice check, close speech is the user's, as Varys itself goes by.
    return stretch.db >= closeMinDb ? "user" : "other";
  };

  const sounds: ReplaySound[] = stretches.map((stretch) => ({
    at: stretch.t,
    ms: stretch.ms,
    device: stretch.device,
    who: whoOf(stretch),
    db: stretch.db,
    text: stretch.text ?? "",
  }));
  const given = new Set(sounds.filter((sound) => sound.text !== ""));

  // Words for the stretches the tape gives none: the live voice's first, as it heard everything
  // in a conversation, then Varys's own speech-to-text for the rest.
  const pieces: Piece[] = [
    ...heardPieces(tape),
    ...tape.entries.flatMap((entry) =>
      entry.kind === "transcribed" && entry.text.trim() !== ""
        ? [{ from: entry.t - entry.ms, to: entry.t, text: entry.text, live: false }]
        : [],
    ),
  ];
  const filled = new Set<ReplaySound>();
  for (const piece of pieces) {
    // The live voice's words come in while the user talks and a little after: as long before
    // the last of them as saying them takes, at least.
    const said = wordsOf(piece.text).length * wordMs;
    const from = piece.live ? Math.min(piece.from, piece.to - said) - transcriptLagMs : piece.from;
    const near = sounds.filter((sound) => sound.at < piece.to && sound.at + sound.ms > from);
    const open = near.filter((sound) => !given.has(sound) && !(filled.has(sound) && !piece.live));
    // The tape gives these words already, or another piece did.
    if (open.length === 0 && near.length > 0) continue;
    if (open.length === 0) {
      // Nothing on the tape heard it: the user said it, ending as the words came in.
      const ms = Math.max(wakeMs, wordsOf(piece.text).length * wordMs);
      sounds.push({
        at: Math.max(0, piece.to - ms),
        ms,
        device: firstDevice,
        who: "user",
        db: closeDb,
        text: piece.text.trim(),
      });
      continue;
    }
    // Spread the words over the stretches, by how long each one is.
    const all = wordsOf(piece.text);
    const total = open.reduce((sum, sound) => sum + sound.ms, 0);
    let next = 0;
    for (const [index, sound] of open.entries()) {
      const count =
        index === open.length - 1 ? all.length - next : Math.round((all.length * sound.ms) / total);
      const text = all.slice(next, next + count).join(" ");
      next += count;
      sound.text = filled.has(sound) ? `${sound.text} ${text}`.trim() : text;
      filled.add(sound);
    }
  }

  // "Hey Varys" ends where the wake word fired.
  for (const entry of tape.entries) {
    if (entry.kind !== "wake") continue;
    const sound = sounds.find(
      (s) => s.device === entry.device && s.at <= entry.t && entry.t <= s.at + s.ms + 300,
    );
    if (sound === undefined) {
      sounds.push({
        at: Math.max(0, entry.t - wakeMs),
        ms: Math.min(wakeMs, entry.t),
        device: entry.device,
        who: "user",
        db: closeDb,
        text: "Hey Varys",
      });
      continue;
    }
    const rest = startsWithWakePhrase(sound.text) ? withoutWakePhrase(sound.text) : sound.text;
    const end = sound.at + sound.ms;
    const wakeEnd = Math.min(end, Math.max(entry.t, sound.at + minSoundMs));
    sound.ms = wakeEnd - sound.at;
    const wordsLeft = rest.trim();
    sound.text = "Hey Varys";
    if (end - wakeEnd >= minSoundMs && wordsLeft !== "") {
      sounds.push({ ...sound, at: wakeEnd, ms: end - wakeEnd, text: wordsLeft });
    }
  }

  // One thing at a time on a device: an earlier stretch ends where the next begins.
  sounds.sort((a, b) => a.at - b.at);
  const last = new Map<string, ReplaySound>();
  const kept: ReplaySound[] = [];
  for (const sound of sounds) {
    const before = last.get(sound.device);
    if (before !== undefined && before.at + before.ms > sound.at) {
      before.ms = Math.max(minSoundMs, sound.at - before.at);
      if (before.at + before.ms > sound.at) {
        const shift = before.at + before.ms - sound.at;
        sound.at += shift;
        sound.ms = Math.max(minSoundMs, sound.ms - shift);
      }
    }
    kept.push(sound);
    last.set(sound.device, sound);
  }
  // Varys takes a microphone's audio in whole pieces, and a phone in the sim sends audio only
  // while someone talks: a sound that ends partway into a piece would wait there for the next
  // one, and the wake word would never hear "Hey Varys" to the end.
  for (const sound of kept) {
    const end = Math.round((sound.at + sound.ms) / micPieceMs) * micPieceMs;
    sound.at = Math.round(sound.at / micPieceMs) * micPieceMs;
    sound.ms = Math.max(micPieceMs, end - sound.at);
  }
  return kept;
}

/** Claude handing a request on to a project, as the scene's `handOff` does. */
export type ReplayHandOff = (project: string, request: string, sameChat: boolean) => unknown;

/**
 * Claude as it answered on the tape: a request gets the recorded answer for the same words,
 * after as long as it took then, handing on to projects as it did then. A project gets what
 * the hand-off says it answered. Anything else gets `fallback`.
 */
export function replayAgent(
  tape: Tape,
  options: {
    fallback?: { ms: number; spoken: string };
    /** How long a project takes over a request the tape says nothing about. */
    projectMs?: number;
    handOff?: ReplayHandOff;
  } = {},
): AgentScript {
  const fallback = options.fallback ?? { ms: 2000, spoken: "Done." };
  const answers = tape.entries.filter((entry): entry is TapeAnswer => entry.kind === "answer");
  const handOffs = tape.entries.filter((entry): entry is TapeHandOff => entry.kind === "handoff");
  const used = new Set<TapeAnswer | TapeHandOff>();
  const best = <T extends TapeAnswer | TapeHandOff>(
    list: T[],
    words: (entry: T) => string,
    request: string,
  ) => {
    let found: T | undefined;
    let score = 0.5;
    for (const entry of list) {
      if (used.has(entry)) continue;
      const share = overlap(request, words(entry));
      if (share >= score) {
        found = entry;
        score = share;
      }
    }
    if (found !== undefined) used.add(found);
    return found;
  };
  return async (task, { work, write }) => {
    if (task.kind === "routine") {
      await work(fallback.ms);
      return { ok: true, spoken: "" };
    }
    if (task.folder !== undefined) {
      // A project working on what was handed on to it.
      const handed = best(handOffs, (entry) => entry.request, task.request);
      await work(handed?.answer?.ms ?? options.projectMs ?? 30_000);
      const text = handed?.answer?.text ?? fallback.spoken;
      return { ok: text !== "", spoken: text };
    }
    const answer = best(answers, (entry) => entry.words, task.request);
    const text = answer === undefined || answer.text === "" ? fallback.spoken : answer.text;
    // Called off on the tape while Claude still worked: it would have taken longer.
    const ms =
      answer === undefined
        ? fallback.ms
        : answer.cancelled
          ? answer.ms + cancelledExtraMs
          : answer.ms;
    const firstMs = Math.min(ms, answer?.cancelled === false ? (answer.firstMs ?? ms) : ms);
    // What it handed on to projects while it worked, at the same moments.
    const steps =
      answer === undefined
        ? []
        : handOffs
            .filter((entry) => entry.t >= answer.t && entry.t <= answer.t + answer.ms)
            .map((entry) => ({ at: entry.t - answer.t, entry }));
    let spent = 0;
    const until = async (at: number) => {
      if (at > spent) await work(at - spent);
      spent = Math.max(spent, at);
    };
    for (const step of steps.filter((each) => each.at <= firstMs)) {
      await until(step.at);
      options.handOff?.(step.entry.project, step.entry.request, step.entry.sameChat);
    }
    await until(firstMs);
    if (text !== "") write(text);
    for (const step of steps.filter((each) => each.at > firstMs)) {
      await until(step.at);
      options.handOff?.(step.entry.project, step.entry.request, step.entry.sameChat);
    }
    await until(ms);
    return { ok: text !== "", spoken: text };
  };
}

export interface ReplayOptions {
  /** Claude, if not as it answered on the tape. */
  agent?: AgentScript;
  /** How long the scene goes on after the tape ends. */
  tailMs?: number;
  /** Anything else for the sim. */
  sim?: Partial<SimOptions>;
}

export interface Replayed {
  sim: Sim;
  live: ReplayLive;
  sounds: ReplaySound[];
  report: ReplayReport;
}

/** Plays a tape in a new sim. Stop the sim afterwards. */
export async function replay(tape: Tape, options: ReplayOptions = {}): Promise<Replayed> {
  const sounds = soundsOf(tape);
  const deviceIds = [
    ...new Set([
      ...(tape.start.devices ?? []).map((device) => device.id),
      ...sounds.map((sound) => sound.device),
    ]),
  ];
  // The tape's first device is the sim's phone; any others come with it.
  const simDevice = (id: string) => (id === deviceIds[0] ? undefined : id);
  const extra = deviceIds.slice(1).map((id) => ({
    id,
    name: tape.start.devices?.find((device) => device.id === id)?.name ?? id,
  }));
  let live: ReplayLive | undefined;
  const voice = tape.start.voice;
  // Projects Claude handed on to, as the tape names them, each with a folder of its own.
  const projectsDir = await mkdtemp(join(tmpdir(), "varys-replay-"));
  const named = [
    ...new Set([
      ...(tape.start.projects ?? []).map((project) => project.name),
      ...tape.entries.flatMap((entry) => (entry.kind === "handoff" ? [entry.project] : [])),
    ]),
  ];
  const projects = named.map((name) => ({ name, folder: join(projectsDir, name) }));
  for (const project of projects) await mkdir(project.folder, { recursive: true });
  let scene: Sim | undefined;
  const sim = await createSim({
    liveStandIn: (made) => {
      live = createReplayLive(tape, made);
      return live;
    },
    agent:
      options.agent ??
      replayAgent(tape, {
        handOff: (project, request, sameChat) => scene?.handOff(project, request, sameChat),
      }),
    quietSeconds: tape.start.quietSeconds ?? 30,
    ...(voice === "known" || voice === "learning" ? { yourVoice: voice } : {}),
    ...(extra.length === 0 ? {} : { devices: extra }),
    ...(projects.length === 0 ? {} : { projects }),
    ...options.sim,
  });
  scene = sim;
  const stop = sim.stop;
  sim.stop = async () => {
    await stop();
    await rm(projectsDir, { recursive: true, force: true });
  };
  for (const sound of sounds) {
    await sim.wait(Math.max(0, sound.at - sim.now()));
    const deviceId = simDevice(sound.device);
    sim.hears({
      source: sound.who === "user" ? "user" : "other",
      text: sound.text,
      ms: sound.ms,
      levelDb: sound.db,
      ...(deviceId === undefined ? {} : { deviceId }),
    });
  }
  await sim.wait(Math.max(0, tapeEnd(tape) - sim.now()) + (options.tailMs ?? 15_000));
  // Then until Claude is done with everything, for a while at most.
  for (
    let waited = 0;
    waited < maxWorkMs && sim.tasks.some((task) => task.endedAt === undefined);
    waited += 1000
  ) {
    await sim.wait(1000);
  }
  // And for the last answer to be said.
  await sim.wait(10_000);
  if (live === undefined) throw new Error("the sim never made the live voice");
  return { sim, live, sounds, report: reportOn(sim, sounds, live) };
}

/** Reads a tape file. */
export async function loadTape(path: string): Promise<Tape> {
  return parseTape(await readFile(path, "utf8"));
}

/** How Varys did with a tape, in the measures that should only ever get better. */
export interface ReplayReport {
  /** What Claude was asked, when, and how long after the user stopped saying it. */
  requests: Array<{
    words: string;
    at: number;
    afterMs: number | undefined;
    added: string[];
    cancelled: boolean;
    /** The project folder it ran in, if not Varys's own. */
    folder?: string;
  }>;
  /** What Varys said out loud, and when it started. */
  said: Array<{ at: number; text: string }>;
  /** Times Varys asked "Was that for me?" about the user's own words. */
  askedTheUser: number;
  /** Words someone else said (a TV, a guest) that ended up in a request. */
  leaks: string[];
  /** Things the user said in one go that went to Claude as two requests or more. */
  splits: string[];
  /** Requests called off though the user never said stop. */
  cancelled: string[];
  /** Times Varys said it stopped though the user never said stop. */
  stoppedUnasked: number;
  /** Times Varys started talking while the user was still talking. */
  overUser: number;
  /** The longest wait from the user stopping to Claude starting. */
  slowestMs: number | undefined;
  /** Things the live voice did on the tape while Varys had no session open. */
  missed: number;
}

function plainWords(text: string): string[] {
  return wordsOf(text.toLowerCase().replace(/[^\p{L}\p{N}' ]+/gu, " "));
}

/**
 * Whether `request` holds what was `said`: four words of it in a row, or all of it when it is
 * shorter than that.
 */
function holds(request: string, said: string): boolean {
  const saidWords = plainWords(said);
  const requestWords = plainWords(request).join(" ");
  if (saidWords.length === 0) return false;
  if (saidWords.length < 4) return ` ${requestWords} `.includes(` ${saidWords.join(" ")} `);
  for (let i = 0; i + 4 <= saidWords.length; i++) {
    if (` ${requestWords} `.includes(` ${saidWords.slice(i, i + 4).join(" ")} `)) return true;
  }
  return false;
}

/** The user's speech a request came from: mostly its words, said before it. */
function sourceOf(user: ReplaySound[], words: string, before: number): ReplaySound | undefined {
  return user
    .filter(
      (sound) => sound.at < before && holds(words, sound.text) && overlap(sound.text, words) >= 0.6,
    )
    .at(-1);
}

/** A pause shorter than this inside what the user says is a breath, not the end of a thought. */
const breathMs = 2000;

const wasThatForMe = /\bwas that for me\b/i;
const stopped = /\bI stopped\b/i;
const stopWords = /\b(stop|cancel|never ?mind)\b/i;

export function reportOn(sim: Sim, sounds: ReplaySound[], live: ReplayLive): ReplayReport {
  const user = sounds.filter((sound) => sound.who === "user" && sound.text !== "");
  const voice = sim.tasks.filter((task) => task.kind === "voice");
  const sceneStart = Date.now() - sim.now();
  const sources = voice.map((task) => sourceOf(user, task.request, task.startedAt - sceneStart));
  const requests = voice.map((task, index) => {
    const at = task.startedAt - sceneStart;
    const from = sources[index];
    return {
      words: task.request,
      at,
      afterMs: from === undefined ? undefined : Math.max(0, at - (from.at + from.ms)),
      added: task.added,
      cancelled: task.cancelled,
      ...(task.folder === undefined ? {} : { folder: task.folder }),
    };
  });
  const said = sim.played
    .filter((entry) => entry.source === "tts" || entry.source === "live")
    .reduce<Array<{ at: number; text: string; end: number }>>((all, entry) => {
      const last = all.at(-1);
      if (last !== undefined && last.text === entry.text && entry.start - last.end < 50) {
        last.end = entry.end;
      } else all.push({ at: entry.start, text: entry.text, end: entry.end });
      return all;
    }, []);
  const askedTheUser = said.filter((entry) => {
    if (!wasThatForMe.test(entry.text)) return false;
    const before = sounds.filter((sound) => sound.at + sound.ms <= entry.at && sound.text !== "");
    return before.at(-1)?.who === "user";
  }).length;
  const leaks = sounds
    .filter((sound) => sound.who === "other" && wordsOf(sound.text).length >= 3)
    .filter((sound) => voice.some((task) => holds(task.request, sound.text)))
    .map((sound) => sound.text);
  // One thing said went out as two requests or more: the same speech, or speech that went on
  // after only a breath.
  const splits = user
    .filter((sound) => voice.filter((task) => holds(task.request, sound.text)).length >= 2)
    .map((sound) => sound.text);
  // Requests Claude handed on to projects come from no speech of the user's, and don't count.
  const spoken = sources.filter((source): source is ReplaySound => source !== undefined);
  for (const [index, source] of spoken.entries()) {
    const before = spoken[index - 1];
    if (before === undefined || before === source) continue;
    const pause = source.at - (before.at + before.ms);
    if (pause >= 0 && pause < breathMs) splits.push(`${before.text} / ${source.text}`);
  }
  const askedToStop = (from: number, to: number) =>
    user.some(
      (sound) => sound.at <= to && sound.at + sound.ms >= from && stopWords.test(sound.text),
    );
  const cancelled = voice
    .filter(
      (task) =>
        task.cancelled &&
        !askedToStop(task.startedAt - sceneStart - 2000, (task.endedAt ?? Date.now()) - sceneStart),
    )
    .map((task) => task.request);
  const stoppedUnasked = said.filter(
    (entry) => stopped.test(entry.text) && !askedToStop(entry.at - 15_000, entry.at),
  ).length;
  const overUser = said.filter((entry) =>
    user.some((sound) => sound.at + 300 < entry.at && entry.at < sound.at + sound.ms - 300),
  ).length;
  const waits = requests.flatMap((request) =>
    request.afterMs === undefined ? [] : [request.afterMs],
  );
  return {
    requests,
    said: said.map(({ at, text }) => ({ at, text })),
    askedTheUser,
    leaks,
    splits,
    cancelled,
    stoppedUnasked,
    overUser,
    slowestMs: waits.length === 0 ? undefined : Math.max(...waits),
    missed: live.missed.length,
  };
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/** The report as lines to read: the measures, then what went to Claude and what was said. */
export function describeReport(report: ReplayReport): string[] {
  const lines = [
    `requests to Claude: ${report.requests.length}` +
      (report.slowestMs === undefined
        ? ""
        : `, slowest ${seconds(report.slowestMs)} after the user stopped`),
    `"Was that for me?" about the user's own words: ${report.askedTheUser}`,
    `someone else's words in a request: ${report.leaks.length}`,
    `one thing said, two requests or more: ${report.splits.length}`,
    `requests called off unasked: ${report.cancelled.length}`,
    `"I stopped" though the user didn't ask: ${report.stoppedUnasked}`,
    `Varys started talking over the user: ${report.overUser}`,
  ];
  if (report.missed > 0) lines.push(`live voice events with no session open: ${report.missed}`);
  for (const request of report.requests) {
    const wait = request.afterMs === undefined ? "" : ` (+${seconds(request.afterMs)})`;
    const added = request.added.length === 0 ? "" : ` + ${request.added.join(" + ")}`;
    const off = request.cancelled ? " [called off]" : "";
    const where = request.folder === undefined ? "" : ` [in ${request.folder}]`;
    lines.push(`  ${seconds(request.at)} asked${wait}${where}: ${request.words}${added}${off}`);
  }
  for (const entry of report.said) lines.push(`  ${seconds(entry.at)} said: ${entry.text}`);
  return lines;
}

/** Where the user's words went on the tape itself, as lines to read beside a replay's report. */
export function describeTape(tape: Tape): string[] {
  const lines: string[] = [];
  for (const entry of tape.entries) {
    if (entry.kind === "routed") {
      const to = entry.to === "answer" ? "asked" : entry.to === "stop" ? "told to stop" : "heard";
      const reply = entry.say === undefined ? "" : ` (Varys said: ${entry.say})`;
      lines.push(`  ${seconds(entry.t)} ${to}: ${entry.words}${reply}`);
    } else if (entry.kind === "answer" && entry.cancelled) {
      lines.push(`  ${seconds(entry.t + entry.ms)} called off: ${entry.words}`);
    } else if (entry.kind === "handoff") {
      lines.push(`  ${seconds(entry.t)} handed on to ${entry.project}: ${entry.request}`);
    }
  }
  return lines;
}

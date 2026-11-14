// The FLOW panel and the NOW line: what Varys sends where, and what comes back.
import type { ViewState } from "../../control/control-protocol.js";
import { openables } from "./agents.js";
import { fixed, type Seg, spinner } from "./draw.js";
import type { Frame, RenderOptions } from "./frame.js";
import { agentTone, clip, type Tone, width, wrap } from "./text.js";
import { clock, shortFolder } from "./words.js";

/** "  · ~/Clients and notes · new chat": the folder and the chat a line went to. */
function where(entry: ViewState["conversation"][number], home?: string): Seg[] {
  const parts = [
    ...(entry.folder === undefined ? [] : [shortFolder(entry.folder, home)]),
    ...(entry.chat === undefined ? [] : [entry.chat]),
  ];
  return parts.length === 0 ? [] : [{ text: `  · ${parts.join(" · ")}`, tone: "faint" }];
}

type Entry = ViewState["conversation"][number];

/** Varys's first reply to what the user said: what it said, asked or sent on. */
function replies(entry: Entry): boolean {
  return entry.who === "varys" && entry.kind !== "started";
}

/**
 * How long Varys took to answer each thing the user said, by the reply's place in the
 * conversation: from the user's words to Varys's first reply.
 */
export function answerTimes(conversation: readonly Entry[]): Map<number, number> {
  const times = new Map<number, number>();
  let since: number | undefined;
  conversation.forEach((entry, index) => {
    if (entry.who === "you") since = entry.at;
    else if (since !== undefined && replies(entry)) {
      times.set(index, Math.max(0, entry.at - since));
      since = undefined;
    }
  });
  return times;
}

/** When the user last spoke, while Varys hasn't answered yet. */
export function waitingSince(state: ViewState): number | undefined {
  if (state.voice !== "working") return undefined;
  const last = state.conversation.findLastIndex((entry) => entry.who === "you");
  if (last < 0) return undefined;
  const answered = state.conversation.slice(last + 1).some(replies);
  return answered ? undefined : state.conversation[last]?.at;
}

/** "0.8s", "7.4s", "16s", "2m 05s": a wait, in the fewest characters. */
export function seconds(ms: number): string {
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  const whole = Math.round(ms / 1000);
  return `${Math.floor(whole / 60)}m ${String(whole % 60).padStart(2, "0")}s`;
}

/** An answer that took this long is shown in the working colour, to stand out. */
const slowMs = 10_000;

/** One step of the flow, e.g. "you ─▶ varys" with the words, or "varys ─▶ website  ✓ sent". */
function flowRows(
  entry: Entry,
  inner: number,
  showTime: boolean,
  home?: string,
  took?: number,
): Seg[][] {
  const time: Seg[] = showTime ? [{ text: `${clock(entry.at, true)}  `, tone: "faint" }] : [];
  const nameWidth = 9;
  const who = entry.who;
  const toneOf = (name: string): Tone =>
    name === "you" ? "ink" : name === "varys" ? "brand" : agentTone(name);
  let from = who;
  let arrow = " ─▶ ";
  let to = "varys";
  let text = entry.text;
  let textTone: Tone = "ink";
  let tail: Seg[] = [];
  switch (entry.kind) {
    case "sent":
      to = entry.to ?? "agent";
      tail = [{ text: "  ✓ sent", tone: "good" }, ...where(entry, home)];
      text = `“${entry.text}”`;
      break;
    case "started":
      to = entry.to ?? "claude";
      arrow = " ─▶ ";
      text = `started: ${entry.text}`;
      textTone = "work";
      tail = where(entry, home);
      break;
    case "asked":
      to = "you";
      arrow = " ?▶ ";
      textTone = "bad";
      break;
    default:
      if (who === "varys") {
        arrow = " ─◉ ";
        to = "says";
        textTone = "speak";
      } else if (who !== "you") {
        to = "varys";
      }
  }
  if (took !== undefined) {
    tail = [...tail, { text: `  · in ${seconds(took)}`, tone: took >= slowMs ? "work" : "faint" }];
  }
  if (from.length > nameWidth) from = clip(from, nameWidth);
  const lead: Seg[] = [
    ...time,
    { text: fixed(from, nameWidth), tone: toneOf(who), bold: true },
    { text: arrow, tone: "faint" },
    { text: fixed(to, nameWidth), tone: to === "says" ? "speak" : toneOf(to) },
    { text: " " },
  ];
  const leadWidth = (showTime ? 10 : 0) + nameWidth * 2 + width(arrow) + 1;
  const room = Math.max(8, inner - leadWidth);
  const pieces = wrap(text, room);
  const rows: Seg[][] = [];
  pieces.forEach((piece, index) => {
    const last = index === pieces.length - 1;
    rows.push([
      ...(index === 0 ? lead : [{ text: " ".repeat(leadWidth) }]),
      { text: piece, tone: textTone },
      ...(last ? tail : []),
    ]);
  });
  return rows;
}

/**
 * The agent the flow shows alone: the session picked in AGENTS, by the name its lines carry.
 * Undefined when Varys's own row or a task is picked, and the flow shows everything.
 */
export function flowFocus(state: ViewState, frame: Frame): string | undefined {
  const picked = openables(state)[frame.selected];
  if (picked?.kind !== "session") return undefined;
  return picked.session.name.split(", ")[0] ?? picked.session.name;
}

/** Whether a step of the flow went to or came from the agent named. */
function involves(entry: Entry, name: string): boolean {
  const same = (other?: string) => other?.toLowerCase() === name.toLowerCase();
  return same(entry.who) || same(entry.to);
}

export function flowBody(
  state: ViewState,
  frame: Frame,
  inner: number,
  options: RenderOptions,
): Seg[][] {
  if (frame.pane === "log") {
    const rows: Seg[][] = [];
    for (const entry of state.log) {
      const time = new Date(entry.at).toTimeString().slice(0, 8);
      for (const [index, piece] of wrap(entry.text, inner - 10).entries()) {
        rows.push([
          { text: index === 0 ? `${time}  ` : "          ", tone: "faint" },
          { text: piece, tone: "quiet" },
        ]);
      }
    }
    if (rows.length === 0) rows.push([{ text: "Nothing logged yet.", tone: "quiet" }]);
    return rows;
  }
  const rows: Seg[][] = [];
  const showTime = inner >= 60;
  const focus = flowFocus(state, frame);
  const times = answerTimes(state.conversation);
  state.conversation.forEach((entry, index) => {
    // What you said is kept when Varys passed it to the agent next.
    const next = state.conversation[index + 1];
    const passed = entry.who === "you" && next !== undefined && involves(next, focus ?? "");
    if (focus !== undefined && !involves(entry, focus) && !passed) return;
    rows.push(...flowRows(entry, inner, showTime, options.home, times.get(index)));
  });
  const tick = options.tick ?? 0;
  const since = waitingSince(state);
  if (since !== undefined && focus === undefined) {
    rows.push([
      { text: showTime ? " ".repeat(10) : "" },
      { text: fixed("varys", 9), tone: "brand", bold: true },
      { text: ` ${spinner[tick % spinner.length]}  `, tone: "work" },
      { text: `working on it · ${seconds(options.now - since)}`, tone: "work" },
    ]);
  }
  const working = state.sessions.filter((session) => session.state === "working");
  for (const session of working) {
    const name = session.name.split(", ")[0] ?? session.name;
    if (focus !== undefined && name !== focus) continue;
    rows.push([
      { text: showTime ? " ".repeat(10) : "" },
      { text: fixed(name, 9), tone: agentTone(name), bold: true },
      { text: ` ${spinner[tick % spinner.length]}  `, tone: "work" },
      { text: `working${session.note === undefined ? "" : ` · ${session.note}`}`, tone: "work" },
    ]);
  }
  if (rows.length === 0 && focus !== undefined) {
    rows.push([
      { text: `Nothing between Varys and ${focus} yet. `, tone: "quiet" },
      { text: "Pick varys to see everything.", tone: "faint" },
    ]);
  }
  if (rows.length === 0) {
    rows.push([
      { text: "Say “Hey Varys”. What you say, what Varys sends to your agents", tone: "quiet" },
    ]);
    rows.push([{ text: "and what they send back shows up here, step by step.", tone: "quiet" }]);
  }
  return rows;
}

/** How long the NOW line says Varys heard the user and stayed quiet. */
const stayedQuietMs = 8000;

/** The NOW line: what Varys is doing this moment, in a few words. */
export function nowLine(state: ViewState, options: RenderOptions): Seg[] {
  const tick = options.tick ?? 0;
  const latest = state.conversation.at(-1);
  const recent = latest !== undefined && options.now - latest.at < 20_000 ? latest : undefined;
  const needs = state.sessions.find((session) => session.state === "approval");
  const working = state.sessions.find((session) => session.state === "working");
  let words: Seg[];
  if (state.voice === "asking") {
    words = [{ text: "waiting for your answer", tone: "bad", bold: true }];
  } else if (recent?.kind === "sent") {
    words = [
      { text: "sent to ", tone: "ink" },
      { text: recent.to ?? "an agent", tone: agentTone(recent.to ?? ""), bold: true },
      { text: " ✓", tone: "good" },
    ];
  } else if (state.voice === "speaking") {
    words = [{ text: "speaking", tone: "speak" }];
  } else if (state.voice === "working" || recent?.kind === "started") {
    const since = waitingSince(state);
    words = [
      { text: `working ${spinner[tick % spinner.length]}`, tone: "work" },
      ...(since === undefined
        ? []
        : [{ text: ` ${seconds(options.now - since)}`, tone: "quiet" as Tone }]),
    ];
  } else if (needs !== undefined) {
    const name = needs.name.split(", ")[0] ?? needs.name;
    words = [
      { text: name, tone: agentTone(name), bold: true },
      { text: " needs you", tone: "bad", bold: true },
      { text: needs.note === undefined ? "" : ` · ${needs.note}`, tone: "quiet" },
    ];
  } else if (working !== undefined) {
    const name = working.name.split(", ")[0] ?? working.name;
    words = [
      { text: name, tone: agentTone(name), bold: true },
      { text: " working", tone: "work" },
      { text: working.note === undefined ? "" : ` · ${working.note}`, tone: "quiet" },
    ];
  } else if (state.voice === "listening") {
    words = [{ text: "listening", tone: "listen" }];
  } else if (
    state.voice === "ready" &&
    state.stayedQuiet !== undefined &&
    options.now - state.stayedQuiet.at < stayedQuietMs
  ) {
    words = [
      { text: "heard you, stayed quiet: ", tone: "ink" },
      { text: state.stayedQuiet.why, tone: "quiet" },
      { text: " · say “Hey Varys” to talk to it", tone: "faint" },
    ];
  } else if (state.voice === "no mic") {
    words = [{ text: "no microphone is on; turn one on in the console", tone: "bad" }];
  } else {
    words = [{ text: "ready · say “Hey Varys”", tone: "quiet" }];
  }
  return [{ text: " NOW ", tone: "brand", bold: true }, { text: "▸ ", tone: "faint" }, ...words];
}

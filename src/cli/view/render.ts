import type { PlacesResponse, ViewState } from "../../control/control-protocol.js";
import { speakerName } from "../../conversation/conversation-log.js";
import {
  agentTone,
  type ColorLevel,
  clip,
  gradient,
  type Paint,
  painter,
  pixelPair,
  type Theme,
  type Tone,
  width,
  wrap,
} from "./text.js";

/** Whether the view reaches a running Varys. */
export type Connection = "connecting" | "connected" | "not running" | "starting" | "stopping";

/** A phone pairing link and its QR code, shown over the view. */
export interface Pairing {
  link: string;
  expiresAt: number;
  /** The QR code's modules, row by row, true for dark. */
  modules: boolean[][];
}

/** The roles the devices panel picks a device for, in its order. */
export const panelRoles = ["microphone", "camera", "speaker"] as const;

/** The devices panel: which role is picked, and the place's devices as Varys last said. */
export interface DevicePanel {
  /** Index into `panelRoles`. */
  role: number;
  place?: PlacesResponse["places"][number];
}

/** Everything one frame of the view is drawn from. */
export interface Frame {
  connection: Connection;
  /** What Varys last sent; kept while reconnecting. */
  state?: ViewState;
  /** Which row of AGENTS is picked, to open with enter: 0 is Varys's own conversation. */
  selected: number;
  /** The flow of messages, or Varys's log lines. */
  pane: "flow" | "log";
  /** True when this view started Varys, so quitting stops it. */
  ownsVarys: boolean;
  /** A short message at the foot, e.g. that a session was opened. */
  notice?: string;
  /** What Varys printed while starting, shown until it answers. */
  startLog?: readonly string[];
  /** Shown over the view while pairing a phone. */
  pairing?: Pairing;
  /** Shown over the view while picking the microphone, camera and speaker. */
  devices?: DevicePanel;
  /** Shown over the view after `?`: every key and what it does. */
  help?: boolean;
}

export interface RenderOptions {
  columns: number;
  rows: number;
  now: number;
  level: ColorLevel;
  theme: Theme;
  /** The user's home folder, shown as "~". */
  home?: string;
  /** Counts up on each redraw, for what moves: the orb and the spinners. */
  tick?: number;
}

type Session = ViewState["sessions"][number];
type Task = ViewState["tasks"][number];

/** What a row of AGENTS opens: Varys's own conversation, a session, or a task Varys started. */
export type Openable =
  | { kind: "varys" }
  | { kind: "session"; session: Session }
  | { kind: "task"; task: Task };

/** A piece of a line: plain text in a tone, or text already coloured, with its width. */
type Seg = { text: string; tone?: Tone; bold?: boolean } | { raw: string; w: number };

const bars = "▁▂▃▄▅▆▇█";
const spinner = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const logo = "▓▒░ V A R Y S ░▒▓";
/** The camera picture's panel: 32 pixels wide, plus its frame. */
const eyePanelWidth = 36;
const wideColumns = 100;
const minFlow = 4;
/** The part of the screen under the NOW line the flow always keeps. */
const flowShare = 0.4;
/**
 * The foot's keys, most used first, each with its word: the first set that fits is shown.
 * Every key, with what it does, is one `?` away.
 */
const footKeys = [
  "↑↓ pick · ↵ open · d devices · p pair a phone · tab log · ? all keys · esc quit",
  "↑↓ pick · ↵ open · d devices · ? all keys · esc quit",
  "↵ open · ? all keys · esc quit",
  "? keys · esc quit",
];

/** Every key of the view, with what it does, for the `?` panel. */
const helpKeys: readonly [key: string, does: string][] = [
  ["↑ ↓", "pick a row in AGENTS"],
  ["↵", "open the picked chat; on varys, today's chat with Varys"],
  ["n", "make a new routine, with Claude"],
  ["e", "change how Varys behaves, with Claude"],
  ["d", "pick the microphone, camera and speaker"],
  ["c", "switch to the next camera"],
  ["p", "pair a phone: shows a code to scan"],
  ["tab", "switch between the flow and Varys's log"],
  ["t", "change the colours"],
  ["esc", "quit"],
];

/** "now", "4m", "3h" or "2d" since `at`. */
export function ago(now: number, at: number): string {
  const seconds = Math.max(0, (now - at) / 1000);
  if (seconds < 45) return "now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

function clock(at: number, seconds = false): string {
  const date = new Date(at);
  const pad = (value: number) => String(value).padStart(2, "0");
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return seconds ? `${time}:${pad(date.getSeconds())}` : time;
}

function dayClock(now: number, at: number): string {
  const day = new Date(at);
  if (day.toDateString() === new Date(now).toDateString()) return clock(at);
  return `${day.toLocaleDateString("en-GB", { weekday: "short" })} ${clock(at)}`;
}

export function shortFolder(folder: string | undefined, home: string | undefined): string {
  if (folder === undefined) return "";
  if (home !== undefined && home !== "" && (folder === home || folder.startsWith(`${home}/`))) {
    return `~${folder.slice(home.length)}`;
  }
  return folder;
}

/** "41k", "1.2M": tokens in a few characters. */
function tokens(count: number): string {
  if (count < 1000) return String(count);
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

const sessionOrder = { approval: 0, working: 1, waiting: 2, idle: 3, ended: 4 } as const;

/** Sessions open now, the one that needs the user first, then those that ended. */
function sortedSessions(state: ViewState): Session[] {
  const live = state.sessions
    .filter((session) => session.state !== "ended")
    .sort(
      (a, b) =>
        sessionOrder[a.state ?? "idle"] - sessionOrder[b.state ?? "idle"] ||
        b.lastActive - a.lastActive,
    );
  return [...live, ...state.sessions.filter((session) => session.state === "ended")];
}

/**
 * The rows of AGENTS that enter opens, in order: Varys's own conversation with the tasks it
 * started under it, then the user's sessions, the one that needs the user first.
 */
export function openables(state: ViewState | undefined): Openable[] {
  if (state === undefined) return [];
  return [
    { kind: "varys" },
    ...state.tasks.map((task) => ({ kind: "task" as const, task })),
    ...sortedSessions(state).map((session) => ({ kind: "session" as const, session })),
  ];
}

/** How much a row of AGENTS matters when they don't all fit: lower is kept first. */
function weight(item: Openable, now: number): number {
  if (item.kind === "varys") return 0;
  const row = item.kind === "session" ? item.session : item.task;
  if (row.state === "approval") return 1;
  if (row.state === "working") return 2;
  if (justDone(row, now) || row.state === "failed" || row.state === "waiting") return 3;
  if (item.kind === "session") return row.state === "ended" ? 6 : 4;
  return 5;
}

/** The segments as one line exactly `w` columns wide: cut where they run out, then padded. */
function line(segs: readonly Seg[], w: number, paint: Paint): string {
  let out = "";
  let used = 0;
  for (const seg of segs) {
    const room = w - used;
    if (room <= 0) break;
    if ("raw" in seg) {
      if (seg.w > room) break;
      out += seg.raw;
      used += seg.w;
      continue;
    }
    const text = width(seg.text) <= room ? seg.text : clip(seg.text, room);
    out += seg.tone === undefined ? text : paint(text, seg.tone, seg.bold === true);
    used += width(text);
  }
  return out + " ".repeat(Math.max(0, w - used));
}

/** Text cut or padded to exactly `w` columns. */
function fixed(text: string, w: number): string {
  const cut = clip(text, w);
  return cut + " ".repeat(Math.max(0, w - width(cut)));
}

/** A panel: a rounded frame `w` wide with its title in the top edge, around `body` lines. */
function box(title: Seg[], body: readonly Seg[][], w: number, paint: Paint): string[] {
  const inner = w - 4;
  const head = line([{ text: "╭─ ", tone: "frame" }, ...title, { text: " " }], w - 1, paint);
  const top = head.trimEnd();
  const fill = w - 1 - width(top);
  const lines = [
    `${top}${paint(`${fill > 0 ? " " : ""}${"─".repeat(Math.max(0, fill - 1))}╮`, "frame")}`,
  ];
  for (const segs of body) {
    lines.push(`${paint("│", "frame")} ${line(segs, inner, paint)} ${paint("│", "frame")}`);
  }
  lines.push(paint(`╰${"─".repeat(Math.max(0, w - 2))}╯`, "frame"));
  return lines;
}

/** What the voice is doing, in a word and a colour, with a moving orb. */
function voiceLook(state: ViewState, tick: number): { orb: string; word: string; tone: Tone } {
  switch (state.voice) {
    case "listening":
      return { orb: tick % 6 < 3 ? "◉" : "◎", word: "LISTENING", tone: "listen" };
    case "speaking":
      return { orb: ["◉", "◎", "●", "◎"][tick % 4] ?? "◉", word: "SPEAKING", tone: "speak" };
    case "working":
      return { orb: spinner[tick % spinner.length] ?? "⠋", word: "WORKING", tone: "work" };
    case "asking":
      return { orb: tick % 4 < 2 ? "◉" : "○", word: "ASKING YOU", tone: "bad" };
    case "no mic":
      return { orb: "○", word: "NO MIC", tone: "bad" };
    default:
      return { orb: "◉", word: "READY", tone: "listen" };
  }
}

/** How long a row says "done" after its agent finished working. */
export const doneFlashMs = 10_000;

/** Whether this row's agent finished working a moment ago. */
function justDone(item: { doneAt?: number; state?: string }, now: number): boolean {
  return (
    item.doneAt !== undefined &&
    now - item.doneAt < doneFlashMs &&
    item.state !== "failed" &&
    item.state !== "ended" &&
    item.state !== "approval"
  );
}

/** One AGENTS row: what the session is doing, in its colour and the colour of its state. */
function sessionRow(
  session: Session,
  picked: boolean,
  inner: number,
  options: RenderOptions,
): Seg[] {
  const tick = options.tick ?? 0;
  const name = speakerName(session.name);
  const look: Record<string, { dot: string; word: string; tone: Tone; bold?: boolean }> = {
    approval: { dot: tick % 4 < 2 ? "●" : "○", word: "needs you", tone: "bad", bold: true },
    working: { dot: spinner[tick % spinner.length] ?? "●", word: "working", tone: "work" },
    waiting: { dot: "●", word: "your turn", tone: "good" },
    idle: { dot: "●", word: "all good", tone: "good" },
    ended: { dot: "○", word: "ended", tone: "faint" },
  };
  const state = justDone(session, options.now)
    ? { dot: "✓", word: "✓ done", tone: "good" as Tone, bold: true }
    : (look[session.state ?? "idle"] ?? { dot: "●", word: "all good", tone: "good" });
  const ended = session.state === "ended";
  const time = ago(options.now, session.lastActive);
  const folderWidth = inner >= 74 ? 18 : 0;
  const noteWidth = Math.max(0, inner - 2 - 2 - 14 - 1 - 10 - 1 - folderWidth - 5);
  return [
    { text: picked ? "▸ " : "  ", tone: "listen", bold: true },
    { text: `${state.dot} `, tone: state.tone },
    { text: fixed(name, 14), tone: ended ? "faint" : agentTone(name), bold: !ended },
    { text: " " },
    { text: fixed(state.word, 10), tone: state.tone, ...(state.bold ? { bold: true } : {}) },
    { text: " " },
    ...(folderWidth > 0
      ? [
          {
            text: fixed(shortFolder(session.folder, options.home), folderWidth),
            tone: "faint" as Tone,
          },
        ]
      : []),
    { text: fixed(session.note ?? "", noteWidth), tone: ended ? "faint" : "ink" },
    { text: fixed(time, 5).replace(/^(\S*)(\s*)$/, "$2$1"), tone: "quiet" },
  ];
}

/** Varys's own conversation, the first row of AGENTS. */
function varysRow(state: ViewState, picked: boolean, inner: number, options: RenderOptions): Seg[] {
  const look = voiceLook(state, options.tick ?? 0);
  const said = [...state.conversation].reverse().find((entry) => entry.who === "varys");
  const noteWidth = Math.max(0, inner - 2 - 2 - 14 - 1 - 10 - 1 - 5);
  return [
    { text: picked ? "▸ " : "  ", tone: "listen", bold: true },
    { text: "◆ ", tone: look.tone },
    { text: fixed("varys", 14), tone: "brand", bold: true },
    { text: " " },
    { text: fixed(look.word.toLowerCase(), 10), tone: look.tone },
    { text: " " },
    {
      text: fixed(said === undefined ? "your conversation" : `“${said.text}”`, noteWidth),
      tone: "ink",
    },
    {
      text: fixed(said === undefined ? "" : ago(options.now, said.at), 5).replace(
        /^(\S*)(\s*)$/,
        "$2$1",
      ),
      tone: "quiet",
    },
  ];
}

/**
 * The rows of AGENTS, in at most `room` lines. When they don't all fit, what matters stays:
 * Varys, the picked row, then what needs the user, works or just finished; quiet, done and
 * ended ones fold into one line that counts them.
 */
function agentsBody(
  state: ViewState,
  frame: Frame,
  inner: number,
  options: RenderOptions,
  room = Number.POSITIVE_INFINITY,
): Seg[][] {
  const items = openables(state);
  const lines = items.map((item, index) => {
    const picked = frame.selected === index;
    const rows: Seg[][] = [
      item.kind === "varys"
        ? varysRow(state, picked, inner, options)
        : item.kind === "session"
          ? sessionRow(item.session, picked, inner, options)
          : taskRow(item.task, picked, inner, options),
    ];
    if (picked && item.kind !== "varys") {
      rows.push(...stepRows(item.kind === "session" ? item.session : item.task, inner));
    }
    return rows;
  });
  const total = lines.reduce((sum, rows) => sum + rows.length, 0);
  if (total <= room) return lines.flat();
  // One line goes to the count of what is folded.
  let left = Math.max(1, room - 1);
  const kept = new Set<number>();
  const keep = (index: number) => {
    const size = lines[index]?.length ?? 0;
    if (kept.has(index) || size > left) return;
    kept.add(index);
    left -= size;
  };
  keep(0);
  if (frame.selected < items.length) keep(frame.selected);
  items
    .map((item, index) => ({ index, weight: weight(item, options.now) }))
    .sort((a, b) => a.weight - b.weight || a.index - b.index)
    .forEach(({ index }) => {
      keep(index);
    });
  const folded = { quiet: 0, done: 0, ended: 0, other: 0 };
  items.forEach((item, index) => {
    if (kept.has(index)) return;
    const state =
      item.kind === "session"
        ? item.session.state
        : item.kind === "task"
          ? item.task.state
          : undefined;
    if (item.kind === "session" && state === "ended") folded.ended += 1;
    else if (item.kind === "session" && (state === undefined || state === "idle"))
      folded.quiet += 1;
    else if (item.kind === "task" && state === "done") folded.done += 1;
    else folded.other += 1;
  });
  const count = folded.quiet + folded.done + folded.ended + folded.other;
  const kinds = [
    ...(folded.quiet > 0 ? [`${folded.quiet} quiet`] : []),
    ...(folded.done > 0 ? [`${folded.done} done`] : []),
    ...(folded.ended > 0 ? [`${folded.ended} ended`] : []),
  ];
  const summary: Seg[] = [
    { text: `    + ${count} more`, tone: "quiet" },
    ...(kinds.length === 0 || folded.other > 0
      ? []
      : [{ text: `: ${kinds.join(", ")}`, tone: "faint" as Tone }]),
    { text: "  ↑↓ shows them", tone: "faint" },
  ];
  return [...lines.flatMap((rows, index) => (kept.has(index) ? rows : [])), summary];
}

/**
 * Under the picked row: what its agent said or did before, oldest first, as a small card in
 * the agent's colour, so a glance shows how it got where it is.
 */
function stepRows(item: { steps?: string[]; name?: string }, inner: number): Seg[][] {
  const steps = item.steps ?? [];
  if (steps.length === 0) return [];
  const tone: Tone =
    item.name === undefined ? "quiet" : agentTone(item.name.split(", ")[0] ?? item.name);
  const indent = 6;
  return steps.map((step, index) => [
    { text: " ".repeat(indent - 2) },
    { text: index === steps.length - 1 ? "└ " : "│ ", tone },
    { text: clip(step, Math.max(0, inner - indent)), tone: "quiet" },
  ]);
}

/** A task Varys started: what was asked, how it's going and the folder it runs in. */
function taskRow(task: Task, picked: boolean, inner: number, options: RenderOptions): Seg[] {
  const tick = options.tick ?? 0;
  const look: Record<string, { word: string; tone: Tone; bold?: boolean }> = {
    approval: { word: "needs you", tone: "bad", bold: true },
    working: { word: "working", tone: "work" },
    failed: { word: "failed", tone: "bad" },
    done: { word: "done", tone: "quiet" },
  };
  const state = justDone(task, options.now)
    ? { word: "✓ done", tone: "good" as Tone, bold: true }
    : (look[task.state ?? "done"] ?? { word: "done", tone: "quiet" });
  const active = task.state === "working" || task.state === "approval";
  const mark =
    task.state === "approval"
      ? tick % 4 < 2
        ? "●"
        : "○"
      : task.state === "working"
        ? (spinner[tick % spinner.length] ?? "↳")
        : "↳";
  const folderWidth = inner >= 74 ? 18 : 0;
  // The end of the folder says which project it is, so a long one loses its start.
  const whole = shortFolder(task.folder, options.home);
  const folder = whole.length < folderWidth ? whole : `…${whole.slice(-(folderWidth - 2))}`;
  const noteWidth = Math.max(0, inner - 6 - 22 - 1 - 10 - 1 - folderWidth - 5);
  return [
    { text: picked ? "▸   " : "    ", tone: "listen", bold: true },
    { text: `${mark} `, tone: active ? state.tone : "faint" },
    { text: fixed(task.title, 22), tone: active ? "ink" : "quiet" },
    { text: " " },
    { text: fixed(state.word, 10), tone: state.tone, ...(state.bold ? { bold: true } : {}) },
    { text: " " },
    ...(folderWidth > 0 ? [{ text: fixed(folder, folderWidth), tone: "faint" as Tone }] : []),
    { text: fixed(task.note ?? "", noteWidth), tone: "quiet" },
    { text: fixed(ago(options.now, task.at), 5).replace(/^(\S*)(\s*)$/, "$2$1"), tone: "quiet" },
  ];
}

function routinesBody(state: ViewState, now: number): Seg[][] {
  const rows: Seg[][] = state.routines.map((routine) => {
    const running = routine.lastRun?.state === "working";
    const when = !routine.enabled
      ? "off"
      : running
        ? "running"
        : routine.nextRun !== undefined
          ? `next ${dayClock(now, routine.nextRun)}`
          : routine.lastRun !== undefined
            ? `ran ${dayClock(now, routine.lastRun.at)}`
            : "";
    return [
      { text: running ? "◷ " : "· ", tone: running ? "work" : "faint" },
      {
        text: fixed(routine.name, 16),
        tone: routine.enabled ? "ink" : "quiet",
        bold: routine.enabled,
      },
      { text: " " },
      { text: fixed(when, 13), tone: running ? "work" : "listen" },
      { text: routine.when, tone: "quiet" },
    ];
  });
  if (rows.length === 0) rows.push([{ text: "No routines yet.", tone: "quiet" }]);
  rows.push([
    { text: "n", tone: "brand", bold: true },
    { text: " new routine  ", tone: "quiet" },
    { text: "e", tone: "brand", bold: true },
    { text: " change how Varys behaves", tone: "quiet" },
  ]);
  return rows;
}

const roleWords = { microphone: "mic", camera: "cam", speaker: "out" } as const;

function devicesBody(state: ViewState, inner: number): Seg[][] {
  const rows: Seg[][] = [];
  const places = state.places.length > 0 ? state.places : [];
  for (const place of places) {
    const current = place.id === state.place.id;
    rows.push([
      { text: current ? "◆ " : "◇ ", tone: current ? "listen" : "quiet" },
      { text: place.name, tone: current ? "ink" : "quiet", bold: current },
    ]);
    for (const role of ["microphone", "camera", "speaker"] as const) {
      const device = place.devices[role];
      rows.push([
        { text: `  ${roleWords[role]}  `, tone: "quiet" },
        device === undefined
          ? { text: "— none", tone: "faint" }
          : { text: device.on ? "● " : "○ ", tone: device.on ? "good" : "bad" },
        ...(device === undefined
          ? []
          : [
              {
                text: device.on ? device.name : `${device.name} (off)`,
                tone: (device.on ? "ink" : "bad") as Tone,
              },
            ]),
      ]);
    }
  }
  if (places.length === 0) rows.push([{ text: "No devices yet.", tone: "quiet" }]);
  const here = places.find((place) => place.id === state.place.id);
  if (here !== undefined && here.devices.camera?.on !== true && state.consoleUrl !== undefined) {
    rows.push([{ text: "Turn a camera on in the console:", tone: "work" }]);
    rows.push([{ text: clip(state.consoleUrl, inner), tone: "listen" }]);
  }
  rows.push([
    { text: "d", tone: "brand", bold: true },
    { text: " pick devices  ", tone: "quiet" },
    { text: "p", tone: "brand", bold: true },
    { text: " pair a phone", tone: "quiet" },
  ]);
  return rows;
}

function eyeBody(state: ViewState, options: RenderOptions): Seg[][] {
  const eye = state.eye;
  if (eye === undefined) {
    return [
      [{ text: "the camera is off", tone: "quiet" }],
      [{ text: "or not sending yet", tone: "faint" }],
    ];
  }
  const rows: Seg[][] = [];
  for (let y = 0; y + 1 < eye.height; y += 2) {
    let raw = "";
    for (let x = 0; x < eye.width; x += 1) {
      raw += pixelPair(
        eye.pixels[y * eye.width + x] ?? 0,
        eye.pixels[(y + 1) * eye.width + x] ?? 0,
        options.level,
        options.theme,
      );
    }
    rows.push([{ raw, w: eye.width }]);
  }
  return rows;
}

/** "  · ~/Clients and notes · new chat": the folder and the chat a line went to. */
function where(entry: ViewState["conversation"][number], home?: string): Seg[] {
  const parts = [
    ...(entry.folder === undefined ? [] : [shortFolder(entry.folder, home)]),
    ...(entry.chat === undefined ? [] : [entry.chat]),
  ];
  return parts.length === 0 ? [] : [{ text: `  · ${parts.join(" · ")}`, tone: "faint" }];
}

/** One step of the flow, e.g. "you ─▶ varys" with the words, or "varys ─▶ website  ✓ sent". */
function flowRows(
  entry: ViewState["conversation"][number],
  inner: number,
  showTime: boolean,
  home?: string,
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

function flowBody(state: ViewState, frame: Frame, inner: number, options: RenderOptions): Seg[][] {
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
  for (const entry of state.conversation) {
    rows.push(...flowRows(entry, inner, showTime, options.home));
  }
  const tick = options.tick ?? 0;
  const working = state.sessions.filter((session) => session.state === "working");
  for (const session of working) {
    const name = session.name.split(", ")[0] ?? session.name;
    rows.push([
      { text: showTime ? " ".repeat(10) : "" },
      { text: fixed(name, 9), tone: agentTone(name), bold: true },
      { text: ` ${spinner[tick % spinner.length]}  `, tone: "work" },
      { text: `working${session.note === undefined ? "" : ` · ${session.note}`}`, tone: "work" },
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
function nowLine(state: ViewState, options: RenderOptions): Seg[] {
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
    words = [{ text: `working ${spinner[tick % spinner.length]}`, tone: "work" }];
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

function header(frame: Frame, options: RenderOptions, paint: Paint): string {
  const { columns, now, level, theme } = options;
  const state = frame.state;
  const left: Seg[] = [
    { raw: gradient(logo, "brand", "speak", level, theme), w: width(logo) },
    { text: "  " },
  ];
  if (frame.connection !== "connected" || state === undefined) {
    const words: Record<Connection, string> = {
      connecting: "connecting",
      connected: "connecting",
      "not running": "not running",
      starting: "starting",
      stopping: "stopping",
    };
    left.push({
      text: `○ ${words[frame.connection]}`,
      tone: frame.connection === "not running" ? "bad" : "quiet",
    });
    return line(left, columns, paint);
  }
  const look = voiceLook(state, options.tick ?? 0);
  const level0 = state.levels
    .map((value) => bars.charAt(Math.min(bars.length - 1, Math.floor(value * bars.length))))
    .join("");
  const live = state.voice === "listening" || state.voice === "speaking";
  left.push(
    { text: `${look.orb} `, tone: look.tone },
    { text: look.word, tone: look.tone, bold: true },
    { text: "  " },
    { text: level0, tone: live ? look.tone : "faint" },
    ...(state.hears === undefined || state.hears.length === 0
      ? []
      : [{ text: `  ♪ ${state.hears.slice(0, 2).join(" · ")}`, tone: "quiet" as Tone }]),
  );
  const open = state.sessions.filter((session) => session.state !== "ended").length;
  const right: Seg[] = [
    ...(state.place.name === ""
      ? []
      : [
          { text: state.place.name, tone: "quiet" as Tone },
          { text: " ◆ ", tone: "faint" as Tone },
        ]),
    { text: clock(now, true), tone: "ink" },
    { text: "   ⟐ ", tone: "faint" },
    { text: `${open} agent${open === 1 ? "" : "s"}`, tone: "quiet" },
    ...(state.tokensToday === undefined
      ? []
      : [{ text: ` · ${tokens(state.tokensToday)} tok today`, tone: "quiet" as Tone }]),
  ];
  const segWidth = (segs: Seg[]) =>
    segs.reduce((sum, seg) => sum + ("raw" in seg ? seg.w : width(seg.text)), 0);
  const gap = columns - segWidth(left) - segWidth(right);
  if (gap < 2) return line(left, columns, paint);
  return line([...left, { text: " ".repeat(gap) }, ...right], columns, paint);
}

function footer(frame: Frame, options: RenderOptions, paint: Paint): string {
  const { columns } = options;
  const quit = frame.ownsVarys ? "esc stop Varys and quit" : "esc quit";
  const notice = frame.notice ?? "";
  const room = columns - 1 - width(notice) - 2;
  const fitting = (choices: readonly string[]) =>
    choices.find((choice) => width(choice) <= room) ?? choices.at(-1) ?? "";
  const keys =
    frame.help === true
      ? "any key closes this"
      : frame.connection === "connected"
        ? frame.pairing !== undefined
          ? "p or esc close"
          : frame.devices !== undefined
            ? "↑↓ mic, camera or speaker · ←→ device · d or esc close"
            : fitting([...footKeys.map((keys) => keys.replace("esc quit", quit)), ...footKeys])
        : frame.connection === "not running"
          ? "↵ start Varys · ? all keys · esc quit"
          : quit;
  return line(
    [
      { text: " " },
      { text: clip(keys, Math.max(0, room)), tone: "quiet" },
      { text: " ".repeat(Math.max(2, room - width(clip(keys, Math.max(0, room))) + 2)) },
      { text: notice, tone: "listen", bold: true },
    ],
    columns,
    paint,
  );
}

type Mark = NonNullable<ViewState["today"]>[number];
const markLooks: Record<Mark["kind"], { tone: Tone; rank: number; word: string }> = {
  heard: { tone: "listen", rank: 0, word: "heard" },
  said: { tone: "speak", rank: 1, word: "said" },
  seen: { tone: "good", rank: 2, word: "seen" },
  done: { tone: "agent0", rank: 3, word: "agent done" },
};
/** The tape covers at least this much of the day, so a quiet morning still reads as a day. */
const tapeMinMs = 3 * 3_600_000;
const tapeRows = 4;
/** The flow keeps at least this many rows; the tape only shows when it does. */
const tapeFlowMin = 10;

/**
 * TODAY: one line for the day so far, from the hour of the first thing that happened to now.
 * Each column is a stretch of time with a dot for what happened in it; the most telling
 * kind wins: an agent done, then someone seen, then Varys speaking, then something heard.
 */
function tapeBody(marks: readonly Mark[], inner: number, now: number): Seg[][] {
  const first = Math.min(marks[0]?.at ?? now, now - tapeMinMs);
  const start = new Date(first);
  start.setMinutes(0, 0, 0);
  const from = start.getTime();
  const span = Math.max(1, now - from);
  const columns = Math.max(1, inner);
  const best: (Mark["kind"] | undefined)[] = Array.from({ length: columns }, () => undefined);
  for (const mark of marks) {
    if (mark.at < from || mark.at > now) continue;
    const column = Math.min(columns - 1, Math.floor(((mark.at - from) / span) * columns));
    const held = best[column];
    if (held === undefined || markLooks[mark.kind].rank > markLooks[held].rank) {
      best[column] = mark.kind;
    }
  }
  const tape: Seg[] = best.map((kind) =>
    kind === undefined ? { text: "─", tone: "faint" } : { text: "●", tone: markLooks[kind].tone },
  );
  // Hour labels under the tape, where they fit.
  const axis = Array.from({ length: columns }, () => " ");
  const hours = Math.ceil(span / 3_600_000);
  const step = Math.max(1, Math.ceil(hours / Math.max(1, Math.floor(columns / 6))));
  let lastEnd = -1;
  for (let hour = 0; hour <= hours; hour += step) {
    const at = from + hour * 3_600_000;
    if (at > now) break;
    const column = Math.floor(((at - from) / span) * columns);
    const text = String(new Date(at).getHours()).padStart(2, "0");
    if (column <= lastEnd || column + text.length > columns - 4) continue;
    for (let index = 0; index < text.length; index += 1) axis[column + index] = text[index] ?? " ";
    lastEnd = column + text.length;
  }
  axis.splice(columns - 3, 3, "n", "o", "w");
  return [tape, [{ text: axis.join(""), tone: "quiet" }]];
}

function tapeTitle(): Seg[] {
  const legend: Seg[] = (["heard", "said", "seen", "done"] as const).flatMap((kind) => [
    { text: "  ● ", tone: markLooks[kind].tone },
    { text: markLooks[kind].word, tone: "faint" as Tone },
  ]);
  return [{ text: "TODAY", tone: "brand", bold: true }, ...legend];
}

/** The QR code in half blocks: two rows of modules per line, with a quiet zone around it. */
function qrLines(modules: boolean[][]): string[] {
  const size = modules.length;
  const dark = (y: number, x: number) => modules[y]?.[x] === true;
  const lines: string[] = [];
  for (let y = -2; y < size + 2; y += 2) {
    let out = "";
    for (let x = -2; x < size + 2; x += 1) {
      const top = dark(y, x);
      const bottom = dark(y + 1, x);
      // Light modules are drawn, dark ones left as the dark background: phones read it either way.
      out += !top && !bottom ? "█" : !top ? "▀" : !bottom ? "▄" : " ";
    }
    lines.push(out);
  }
  return lines;
}

function pairingOverlay(pairing: Pairing, options: RenderOptions, paint: Paint): string[] {
  const qr = qrLines(pairing.modules);
  const qrWidth = width(qr[0] ?? "");
  const w = Math.min(options.columns, Math.max(qrWidth + 4, 60));
  const left = Math.max(0, Math.floor((w - 4 - qrWidth) / 2));
  const minutes = Math.max(0, Math.round((pairing.expiresAt - options.now) / 60_000));
  const code = qr.map((row): Seg[] => [{ text: " ".repeat(left) }, { text: row, tone: "ink" }]);
  // On a short terminal the code itself comes first: it has to be whole to scan.
  const roomy = qr.length + 8 <= options.rows - 1;
  const body: Seg[][] = roomy
    ? [
        [
          {
            text: "Scan with the phone's camera, on the same Wi-Fi as this computer.",
            tone: "ink",
          },
        ],
        [],
        ...code,
        [],
        [{ text: pairing.link, tone: "listen" }],
        [
          {
            text: `The link works once, for ${minutes} more minute${minutes === 1 ? "" : "s"}.`,
            tone: "quiet",
          },
        ],
      ]
    : code;
  return box([{ text: "PAIR A PHONE", tone: "brand", bold: true }], body, w, paint);
}

/** The `?` panel: each key of the view in words, and how to talk to Varys. */
function helpOverlay(frame: Frame, options: RenderOptions, paint: Paint): string[] {
  const w = Math.min(options.columns, 68);
  const keyWidth = 5;
  const body: Seg[][] = helpKeys.map(([key, does]) => [
    { text: fixed(key, keyWidth), tone: "brand", bold: true },
    {
      text:
        key === "esc" && frame.ownsVarys
          ? "quit, and stop Varys: this view started it"
          : key === "esc"
            ? "quit this view; Varys keeps running"
            : does,
      tone: "ink",
    },
  ]);
  body.push([]);
  body.push([{ text: "This view only shows what Varys does: there is no typing.", tone: "quiet" }]);
  body.push([{ text: "To talk to Varys, say “Hey Varys”.", tone: "quiet" }]);
  return box([{ text: "KEYS", tone: "brand", bold: true }], body, w, paint);
}

const panelWords = { microphone: "mic", camera: "camera", speaker: "speaker" } as const;

/** Whether a choice kept in config.json, by id or (part of) a name, means this device. */
function means(chosen: string, device: { id: string; name: string } | undefined): boolean {
  if (device === undefined) return false;
  const flat = (text: string) =>
    text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  return device.id === chosen || (flat(chosen) !== "" && flat(device.name).includes(flat(chosen)));
}

/**
 * The devices panel: each role with the device it uses, the choices ←→ moves between, and a
 * chosen device that is off in red.
 */
function devicesOverlay(panel: DevicePanel, options: RenderOptions, paint: Paint): string[] {
  const w = Math.min(options.columns, 64);
  const place = panel.place;
  const body: Seg[][] = [];
  if (place === undefined) {
    body.push([{ text: "Asking Varys for its devices…", tone: "quiet" }]);
  } else {
    panelRoles.forEach((role, index) => {
      const picked = index === panel.role;
      const using = place.using[role];
      const chosen = place.chosen[role];
      // A device the user chose that isn't there now: Varys uses another until it is.
      const off = chosen !== undefined && !means(chosen, using);
      const shown =
        chosen === undefined
          ? "auto"
          : (place.options[role].find((device) => means(chosen, device))?.name ?? chosen);
      const choices = place.options[role].length;
      body.push([
        { text: picked ? "▸ " : "  ", tone: "listen", bold: true },
        { text: fixed(panelWords[role], 8), tone: picked ? "ink" : "quiet", bold: picked },
        { text: picked ? "◂ " : "  ", tone: "listen" },
        {
          text: shown,
          tone: off ? "bad" : picked ? "listen" : "ink",
          bold: picked,
        },
        { text: picked ? " ▸" : "  ", tone: "listen" },
        ...(off
          ? [{ text: `  off, using ${using?.name ?? "nothing"}`, tone: "bad" as Tone }]
          : chosen === undefined
            ? [{ text: `  ${using?.name ?? "none on"}`, tone: "quiet" as Tone }]
            : []),
        ...(choices === 0 ? [] : [{ text: `  · ${choices} on`, tone: "faint" as Tone }]),
      ]);
    });
    body.push([]);
    body.push([{ text: "auto picks for you; a pick is kept for the next start.", tone: "quiet" }]);
  }
  const title: Seg[] = [
    { text: "DEVICES", tone: "brand", bold: true },
    ...(place === undefined ? [] : [{ text: ` · ${place.name}`, tone: "faint" as Tone }]),
  ];
  return box(title, body, w, paint);
}

/** The device ←→ moves to: "auto" (undefined), then each device that is on, and round again. */
export function nextDevice(
  place: PlacesResponse["places"][number],
  role: (typeof panelRoles)[number],
  by: number,
): { id: string; name: string } | undefined {
  const choices: ({ id: string; name: string } | undefined)[] = [undefined, ...place.options[role]];
  const chosen = place.chosen[role];
  const at =
    chosen === undefined
      ? 0
      : Math.max(
          0,
          choices.findIndex((each) => each !== undefined && means(chosen, each)),
        );
  return choices[(at + by + choices.length) % choices.length];
}

/** Lays out boxes side by side: each column is `w` wide; shorter columns are padded. */
function sideBySide(columns: { lines: string[]; w: number }[], gap: number): string[] {
  const height = Math.max(...columns.map((column) => column.lines.length));
  const out: string[] = [];
  for (let index = 0; index < height; index += 1) {
    out.push(
      columns.map((column) => column.lines[index] ?? " ".repeat(column.w)).join(" ".repeat(gap)),
    );
  }
  return out;
}

/** The view, as `rows` lines of exactly `columns` each. */
export function renderView(frame: Frame, options: RenderOptions): string[] {
  const { columns, rows, now } = options;
  const paint = painter(options.level, options.theme);
  const state = frame.state;
  const connected = frame.connection === "connected" && state !== undefined;
  const lines: string[] = [header(frame, options, paint)];

  if (!connected || state === undefined) {
    lines.push(" ".repeat(columns));
    const body: Seg[][] = [];
    if (frame.connection === "not running") {
      body.push([{ text: "Varys isn't running.", tone: "ink", bold: true }]);
      body.push([]);
      body.push([
        { text: "↵ ", tone: "brand", bold: true },
        { text: "starts it here, and quitting this view stops it.", tone: "quiet" },
      ]);
      body.push([
        { text: "Or run `varys start` in another terminal; this view joins it.", tone: "quiet" },
      ]);
      const said = (frame.startLog ?? []).slice(-Math.max(0, rows - 12));
      if (said.length > 0) {
        body.push([]);
        body.push([{ text: "It stopped. Its last words:", tone: "work" }]);
        for (const text of said) body.push([{ text, tone: "quiet" }]);
      }
    } else if (frame.connection === "starting") {
      body.push([
        {
          text: `Starting Varys ${spinner[(options.tick ?? 0) % spinner.length]}`,
          tone: "listen",
          bold: true,
        },
      ]);
      body.push([]);
      for (const text of (frame.startLog ?? []).slice(-Math.max(0, rows - 9))) {
        body.push([{ text, tone: "quiet" }]);
      }
    } else if (frame.connection === "stopping") {
      body.push([{ text: "Stopping Varys…", tone: "ink", bold: true }]);
    } else {
      body.push([{ text: "Connecting to Varys…", tone: "quiet" }]);
    }
    lines.push(...box([{ text: "VARYS", tone: "brand", bold: true }], body, columns, paint));
  } else {
    lines.push(line(nowLine(state, options), columns, paint));
    const available = rows - lines.length - 1;
    const wide = columns >= wideColumns;
    const rightWidth = wide ? eyePanelWidth : 0;
    const leftWidth = wide ? columns - rightWidth - 1 : columns;
    // What was said and where it went keeps a good part of the screen, however many agents.
    const flowMin = Math.max(minFlow + 2, Math.round(available * flowShare));
    const topBudget = Math.max(0, available - flowMin);

    // Left: AGENTS, then ROUTINES while they fit.
    const agentRows = agentsBody(state, frame, leftWidth - 4, options);
    const routineRows = routinesBody(state, now);
    const agentTitle: Seg[] = [
      { text: "AGENTS", tone: "brand", bold: true },
      { text: ` · ${openables(state).length}`, tone: "faint" },
    ];
    let left: string[];
    const withRoutines = agentRows.length + 2 + routineRows.length + 2;
    if (withRoutines <= topBudget) {
      left = [
        ...box(agentTitle, agentRows, leftWidth, paint),
        ...box([{ text: "ROUTINES", tone: "brand", bold: true }], routineRows, leftWidth, paint),
      ];
    } else {
      const room = Math.max(1, topBudget - 2);
      left = box(
        agentTitle,
        agentsBody(state, frame, leftWidth - 4, options, room),
        leftWidth,
        paint,
      );
    }

    let top: string[];
    if (wide) {
      // Right: the camera picture, then the devices, while they fit.
      const deviceRows = devicesBody(state, rightWidth - 4);
      const eyeRows = eyeBody(state, options);
      const eyeTitle: Seg[] = [
        { text: "EYE", tone: "brand", bold: true },
        ...(state.eye === undefined
          ? []
          : [
              { text: ` · ${state.eye.camera}`, tone: "quiet" as Tone },
              {
                text: now - state.eye.at < 5000 ? " · ● live" : " · stale",
                tone: (now - state.eye.at < 5000 ? "good" : "work") as Tone,
              },
            ]),
      ];
      const leftHeight = Math.min(left.length, topBudget);
      const budget = Math.max(
        leftHeight,
        Math.min(topBudget, deviceRows.length + 2 + eyeRows.length + 2),
      );
      let right: string[] = [];
      if (deviceRows.length + 2 + eyeRows.length + 2 <= budget) {
        right = [
          ...box(eyeTitle, eyeRows, rightWidth, paint),
          ...box([{ text: "DEVICES", tone: "brand", bold: true }], deviceRows, rightWidth, paint),
        ];
      } else if (budget >= 3) {
        right = box(
          [{ text: "DEVICES", tone: "brand", bold: true }],
          deviceRows.slice(0, Math.max(1, budget - 2)),
          rightWidth,
          paint,
        );
      }
      top = sideBySide(
        [
          { lines: left, w: leftWidth },
          { lines: right, w: rightWidth },
        ],
        1,
      );
    } else {
      // Narrow: one line per place for the devices, under the agents.
      const compact: Seg[][] = state.places.map((place) => [
        {
          text: place.id === state.place.id ? "◆ " : "◇ ",
          tone: place.id === state.place.id ? "listen" : "quiet",
        },
        { text: `${place.name}  `, tone: "ink" },
        ...(["microphone", "camera", "speaker"] as const).flatMap((role): Seg[] => {
          const device = place.devices[role];
          return [
            { text: `${roleWords[role]} `, tone: "quiet" },
            {
              text: device === undefined ? "— " : device.on ? "● " : "○ ",
              tone: device === undefined ? "faint" : device.on ? "good" : "bad",
            },
          ];
        }),
      ]);
      top = left;
      if (top.length + compact.length + 2 <= topBudget && compact.length > 0) {
        top = [
          ...top,
          ...box([{ text: "DEVICES", tone: "brand", bold: true }], compact, columns, paint),
        ];
      }
    }
    top = top.slice(0, topBudget);
    lines.push(...top);

    // The day's tape, while the flow still has room under it.
    const marks = state.today ?? [];
    if (marks.length > 0 && rows - lines.length - 1 - tapeRows >= tapeFlowMin) {
      lines.push(...box(tapeTitle(), tapeBody(marks, columns - 4, now), columns, paint));
    }

    // The flow fills what is left, its latest steps at the bottom.
    const flowHeight = rows - lines.length - 1;
    if (flowHeight >= 3) {
      const inner = columns - 4;
      const body = flowBody(state, frame, inner, options);
      const shown = body.slice(-(flowHeight - 2));
      while (shown.length < flowHeight - 2) shown.unshift([]);
      const title: Seg[] =
        frame.pane === "log"
          ? [
              { text: "LOG", tone: "brand", bold: true },
              { text: " · tab for the flow", tone: "faint" },
            ]
          : [
              { text: "FLOW", tone: "brand", bold: true },
              { text: " · you ─▶ varys ─▶ agents ─▶ back", tone: "faint" },
            ];
      lines.push(...box(title, shown, columns, paint));
    }
  }

  const overlay =
    frame.help === true
      ? helpOverlay(frame, options, paint)
      : !connected
        ? undefined
        : frame.pairing !== undefined
          ? pairingOverlay(frame.pairing, options, paint)
          : frame.devices !== undefined
            ? devicesOverlay(frame.devices, options, paint)
            : undefined;
  while (lines.length < rows - 1) lines.push(" ".repeat(columns));
  lines.length = Math.max(0, rows - 1);
  if (overlay !== undefined) {
    const startRow = Math.max(
      0,
      Math.min(2, rows - 1 - overlay.length),
      Math.floor((rows - overlay.length) / 2),
    );
    const leftPad = Math.max(0, Math.floor((columns - width(overlay[0] ?? "")) / 2));
    overlay.forEach((text, index) => {
      const at = startRow + index;
      if (at >= rows - 1) return;
      const w = width(text);
      lines[at] = `${" ".repeat(leftPad)}${text}${" ".repeat(Math.max(0, columns - leftPad - w))}`;
    });
  }
  lines.push(footer(frame, options, paint));
  return lines.slice(0, rows);
}

/** The first moment of the view: the name appears, line by line, for under a second. */
export function renderBoot(progress: number, options: RenderOptions): string[] {
  const { columns, rows } = options;
  const paint = painter(options.level, options.theme);
  const art = [
    "██╗   ██╗ █████╗ ██████╗ ██╗   ██╗███████╗",
    "██║   ██║██╔══██╗██╔══██╗╚██╗ ██╔╝██╔════╝",
    "██║   ██║███████║██████╔╝ ╚████╔╝ ███████╗",
    "╚██╗ ██╔╝██╔══██║██╔══██╗  ╚██╔╝  ╚════██║",
    " ╚████╔╝ ██║  ██║██║  ██║   ██║   ███████║",
    "  ╚═══╝  ╚═╝  ╚═╝╚═╝  ╚═╝   ╚═╝   ╚══════╝",
  ];
  const tagline = "voice · eyes · ears for your agents";
  const artWidth = width(art[0] ?? "");
  const lines: string[] = [];
  const top = Math.max(0, Math.floor((rows - art.length - 2) / 2));
  for (let index = 0; index < rows; index += 1) {
    const at = index - top;
    let text = "";
    if (at >= 0 && at < art.length && artWidth <= columns) {
      const shown = at / art.length < progress;
      const row = art[at] ?? "";
      text = shown ? gradient(row, "brand", "speak", options.level, options.theme) : "";
      const pad = Math.floor((columns - artWidth) / 2);
      lines.push(
        `${" ".repeat(pad)}${text}${" ".repeat(Math.max(0, columns - pad - (shown ? artWidth : 0)))}`,
      );
      continue;
    }
    if (at === art.length + 1 && progress > 0.6) {
      const shown = clip(tagline, columns);
      const pad = Math.floor((columns - width(shown)) / 2);
      lines.push(
        `${" ".repeat(pad)}${paint(shown, "quiet")}${" ".repeat(Math.max(0, columns - pad - width(shown)))}`,
      );
      continue;
    }
    lines.push(" ".repeat(columns));
  }
  return lines;
}

// The AGENTS panel: Varys, the sessions and the tasks Varys started, most urgent first.
import type { ViewState } from "../../control/control-protocol.js";
import { speakerName } from "../../conversation/conversation-log.js";
import { fixed, type Seg, spinner } from "./draw.js";
import type { Frame, Openable, RenderOptions, Session, Task } from "./frame.js";
import { agentTone, clip, type Tone } from "./text.js";
import { ago, shortFolder } from "./words.js";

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

/** What the voice is doing, in a word and a colour, with a moving orb. */
export function voiceLook(
  state: ViewState,
  tick: number,
): { orb: string; word: string; tone: Tone } {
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
export function agentsBody(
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

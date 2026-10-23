import type { ViewState } from "../control-protocol.js";
import { cell, clip, type Paint, type Tone, tail, width, wrap } from "./text.js";

/** Whether the view reaches a running Varys. */
export type Connection = "connecting" | "connected" | "not running" | "starting" | "stopping";

/** Everything one frame of the view is drawn from. */
export interface Frame {
  connection: Connection;
  /** What Varys last sent; kept while reconnecting. */
  state?: ViewState;
  /** What the user is typing. */
  input: string;
  /** The conversation, or Varys's log lines. */
  pane: "conversation" | "log";
  /** True when this view started Varys, so quitting stops it. */
  ownsVarys: boolean;
  /** A short message at the foot, e.g. that typed words were sent. */
  notice?: string;
  /** What Varys printed while starting, shown until it answers. */
  startLog?: readonly string[];
}

export interface RenderOptions {
  columns: number;
  rows: number;
  now: number;
  paint: Paint;
  /** The user's home folder, shown as "~". */
  home?: string;
}

type Session = ViewState["sessions"][number];
type Task = ViewState["tasks"][number];
type Routine = ViewState["routines"][number];

/** One row of a list: a dot, a name, where it runs, its state, a note and a time. */
interface Row {
  dot: "full" | "hollow" | "none";
  tone: Tone;
  name: string;
  nameTone: Tone;
  folder: string;
  state: string;
  stateTone: Tone;
  stateBold?: boolean;
  note: string;
  noteTone: Tone;
  time: string;
  /** Needs the user: drawn with a bar in front. */
  flagged?: boolean;
}

interface Section {
  title: string;
  rows: Row[];
  /** Lower goes first when space runs out. */
  priority: number;
  /** Shown even with no rows, with this line. */
  empty?: string;
}

const margin = 2;
const bars = "▁▂▃▄▅▆▇█";
const minConversation = 4;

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

function clock(at: number): string {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function dayClock(now: number, at: number): string {
  const day = new Date(at);
  if (day.toDateString() === new Date(now).toDateString()) return clock(at);
  return `${day.toLocaleDateString("en-GB", { weekday: "short" })} ${clock(at)}`;
}

function shortFolder(folder: string | undefined, home: string | undefined): string {
  if (folder === undefined) return "";
  if (home !== undefined && home !== "" && (folder === home || folder.startsWith(`${home}/`))) {
    return `~${folder.slice(home.length)}`;
  }
  return folder;
}

const sessionOrder = { approval: 0, working: 1, waiting: 2, idle: 3, ended: 4 } as const;

function sessionRow(session: Session, now: number, home: string | undefined): Row {
  const folder = shortFolder(session.folder, home);
  const base = {
    name: session.name.split(", ")[0] ?? session.name,
    folder,
    note: session.note ?? "",
    time: ago(now, session.lastActive),
  };
  switch (session.state) {
    case "approval":
      return {
        ...base,
        dot: "full",
        tone: "warn",
        nameTone: "ink",
        state: "needs you",
        stateTone: "warn",
        stateBold: true,
        noteTone: "ink",
        flagged: true,
      };
    case "working":
      return {
        ...base,
        dot: "full",
        tone: "accent",
        nameTone: "ink",
        state: "working",
        stateTone: "accent",
        noteTone: "ink",
      };
    case "waiting":
      return {
        ...base,
        dot: "full",
        tone: "good",
        nameTone: "ink",
        state: "your turn",
        stateTone: "good",
        noteTone: "ink",
      };
    case "ended":
      return {
        ...base,
        dot: "hollow",
        tone: "quiet",
        nameTone: "quiet",
        state: "ended",
        stateTone: "quiet",
        noteTone: "quiet",
      };
    default:
      return {
        ...base,
        dot: "hollow",
        tone: "quiet",
        nameTone: "ink",
        state: "idle",
        stateTone: "quiet",
        noteTone: "quiet",
      };
  }
}

function taskRow(task: Task, now: number, home: string | undefined): Row {
  const base = {
    name: task.title,
    folder: shortFolder(task.folder, home),
    note: task.note ?? "",
    time: ago(now, task.at),
  };
  if (task.state === "working") {
    return {
      ...base,
      dot: "full",
      tone: "accent",
      nameTone: "ink",
      state: "working",
      stateTone: "accent",
      noteTone: "ink",
    };
  }
  const failed = task.state === "failed";
  return {
    ...base,
    dot: "hollow",
    tone: failed ? "bad" : "quiet",
    nameTone: "ink",
    state: failed ? "failed" : "done",
    stateTone: failed ? "bad" : "quiet",
    noteTone: "quiet",
  };
}

function routineRow(routine: Routine, now: number): Row {
  const running = routine.lastRun?.state === "working";
  const time = !routine.enabled
    ? "off"
    : running
      ? "running"
      : routine.nextRun !== undefined
        ? `next ${dayClock(now, routine.nextRun)}`
        : routine.lastRun !== undefined
          ? `ran ${dayClock(now, routine.lastRun.at)}`
          : "";
  return {
    dot: running ? "full" : "none",
    tone: "accent",
    name: routine.name,
    nameTone: routine.enabled ? "ink" : "quiet",
    folder: "",
    state: "",
    stateTone: "quiet",
    note: routine.when,
    noteTone: "quiet",
    time,
  };
}

/** The view, as `rows` lines of at most `columns` each. */
export function renderView(frame: Frame, options: RenderOptions): string[] {
  const { columns, rows, now, paint } = options;
  const inner = Math.max(10, columns - 2 * margin);
  const pad = " ".repeat(margin);
  const state = frame.state;
  const connected = frame.connection === "connected" && state !== undefined;

  const header = (): string => {
    const brand = paint("◆ VARYS", "brand");
    let pill: string;
    if (!connected) {
      const words: Record<Connection, string> = {
        connecting: "connecting",
        connected: "connecting",
        "not running": "not running",
        starting: "starting",
        stopping: "stopping",
      };
      const tone: Tone = frame.connection === "not running" ? "bad" : "quiet";
      pill = `${paint("●", tone)} ${paint(words[frame.connection], tone)}`;
    } else {
      const voice = state.voice;
      const tone: Tone =
        voice === "listening"
          ? "good"
          : voice === "no mic"
            ? "bad"
            : voice === "asking"
              ? "warn"
              : voice === "ready"
                ? "good"
                : "accent";
      const word = voice === "asking" ? "asking you" : voice;
      const level = state.levels
        .map((value) => bars.charAt(Math.min(bars.length - 1, Math.floor(value * bars.length))))
        .join("");
      const live = voice === "listening" || voice === "asking";
      pill = `${paint("●", tone)} ${paint(word, live ? tone : "ink", live)}  ${paint(level, live ? tone : "faint")}`;
    }
    const left = `${brand}   ${pill}`;
    if (!connected) return left;
    const named = [
      state.devices.microphone === undefined ? undefined : `mic ${state.devices.microphone}`,
      state.devices.camera === undefined ? undefined : `cam ${state.devices.camera}`,
      state.devices.speaker === undefined ? undefined : `out ${state.devices.speaker}`,
    ].filter((part) => part !== undefined);
    const room = inner - width(left) - 3;
    if (named.length === 0 || room < 12) return left;
    const right = clip(named.join(" · "), room);
    return `${left}${" ".repeat(inner - width(left) - width(right))}${paint(right, "quiet")}`;
  };

  const rule = () => paint("─".repeat(inner), "faint");

  // Columns of a list row; the folder goes first on a narrow terminal.
  const nameWidth = Math.min(18, Math.max(10, Math.floor(columns * 0.15)));
  const folderWidth = columns >= 70 ? Math.min(28, Math.max(12, Math.floor(columns * 0.2))) : 0;
  const stateWidth = 10;

  const drawRow = (row: Row): string => {
    const lead = row.flagged ? `${paint("▌", "warn")} ` : pad;
    const dot =
      row.dot === "full" ? paint("●", row.tone) : row.dot === "hollow" ? paint("○", row.tone) : " ";
    // Sessions and tasks show "12m"; routines "next Sat 08:00".
    const timeWidth = row.state === "" ? 16 : 4;
    const timeCell = cell(row.time, timeWidth, "right");
    let used = 2 + nameWidth + 2;
    let line = `${dot} ${paint(cell(row.name, nameWidth), row.nameTone, row.nameTone === "ink")}  `;
    if (folderWidth > 0 && row.state !== "") {
      line += `${paint(cell(row.folder, folderWidth), "quiet")}  `;
      used += folderWidth + 2;
    }
    if (row.state !== "") {
      line += `${paint(cell(row.state, stateWidth), row.stateTone, row.stateBold === true)}  `;
      used += stateWidth + 2;
    }
    const noteWidth = Math.max(0, inner - used - timeWidth - 2);
    line += `${paint(cell(row.note, noteWidth), row.noteTone)}  `;
    line += paint(timeCell, row.time === "running" ? "accent" : "quiet");
    return `${lead}${line}`;
  };

  const lines: string[] = [];
  const push = (line = "") => lines.push(line);

  push(`${pad}${header()}`);
  push(`${pad}${rule()}`);
  push();

  // Fixed: header, rule, a blank line, the input box (3) and the foot.
  const fixed = 7;

  if (!connected) {
    const body: string[] = [];
    if (frame.connection === "not running") {
      body.push(paint("Varys isn't running.", "ink", true));
      body.push("");
      body.push(
        `${paint("enter", "brand")} ${paint("starts it here, and quitting this view stops it.", "quiet")}`,
      );
      body.push(paint("Or run `varys start` in another terminal; this view joins it.", "quiet"));
      const said = (frame.startLog ?? []).slice(-Math.max(0, rows - fixed - 6));
      if (said.length > 0) {
        body.push("");
        body.push(paint("It stopped. Its last words:", "warn"));
        for (const line of said) body.push(paint(clip(line, inner), "quiet"));
      }
    } else if (frame.connection === "starting") {
      body.push(paint("Starting Varys…", "ink", true));
      body.push("");
      for (const line of (frame.startLog ?? []).slice(-Math.max(0, rows - fixed - 4))) {
        body.push(paint(clip(line, inner), "quiet"));
      }
    } else if (frame.connection === "stopping") {
      body.push(paint("Stopping Varys…", "ink", true));
    } else {
      body.push(paint("Connecting to Varys…", "quiet"));
    }
    for (const line of body) push(`${pad}${line}`);
  } else {
    const live = state.sessions
      .filter((session) => session.state !== "ended")
      .sort(
        (a, b) =>
          sessionOrder[a.state ?? "idle"] - sessionOrder[b.state ?? "idle"] ||
          b.lastActive - a.lastActive,
      );
    const earlier = state.sessions.filter((session) => session.state === "ended");
    const sections: Section[] = [
      {
        title: "LIVE NOW",
        rows: live.map((session) => sessionRow(session, now, options.home)),
        priority: 4,
        empty: "No sessions open. Start one with “Hey Varys, start a task in …”.",
      },
      {
        title: "STARTED BY VARYS",
        rows: state.tasks.map((task) => taskRow(task, now, options.home)),
        priority: 3,
      },
      {
        title: "EARLIER TODAY",
        rows: earlier.map((session) => sessionRow(session, now, options.home)),
        priority: 1,
      },
      {
        title: "ROUTINES",
        rows: state.routines.map((routine) => routineRow(routine, now)),
        priority: 2,
      },
    ].filter((section) => section.rows.length > 0 || section.empty !== undefined);

    // Each section: title, rows (or "+N more" for those left out), and a blank line.
    const shown = new Map(sections.map((section) => [section, section.rows.length]));
    const height = (section: Section) => {
      const count = shown.get(section) ?? 0;
      const rowsShown = section.rows.length === 0 ? 1 : count;
      return 2 + rowsShown + (count < section.rows.length ? 1 : 0);
    };
    const budget = rows - fixed - 1 - minConversation;
    const total = () => sections.reduce((sum, section) => sum + height(section), 0);
    const byPriority = [...sections].sort((a, b) => a.priority - b.priority);
    // The least important section gives way first: fewer rows, then not at all.
    for (const section of byPriority) {
      while (total() > budget && (shown.get(section) ?? 0) > 1) {
        shown.set(section, (shown.get(section) ?? 0) - 1);
      }
      if (total() > budget && section.priority !== 4) {
        sections.splice(sections.indexOf(section), 1);
        shown.delete(section);
      }
    }

    for (const section of sections) {
      const count = section.rows.length;
      const counted = count > 1 ? ` ${paint(`· ${count}`, "faint")}` : "";
      push(`${pad}${paint(section.title, "quiet", true)}${counted}`);
      if (count === 0) push(`${pad}${paint(clip(section.empty ?? "", inner), "quiet")}`);
      const visible = shown.get(section) ?? count;
      for (const row of section.rows.slice(0, visible)) push(drawRow(row));
      if (visible < count) push(`${pad}  ${paint(`+${count - visible} more`, "faint")}`);
      push();
    }

    // The conversation, or the log, fills what is left above the input.
    // Below: a rule, then the input box and the foot.
    const space = Math.max(1, rows - 4 - lines.length - 1);
    push(`${pad}${rule()}`);
    const body: string[] = [];
    if (frame.pane === "log") {
      for (const entry of state.log) {
        const time = new Date(entry.at).toTimeString().slice(0, 8);
        for (const [index, piece] of wrap(entry.text, inner - 10).entries()) {
          body.push(
            `${paint(index === 0 ? time : "", "faint")}${index === 0 ? "  " : "          "}${piece}`,
          );
        }
      }
      if (body.length === 0) body.push(paint("Nothing logged yet.", "quiet"));
    } else {
      const whoWidth = 8;
      for (const line of state.conversation) {
        const tone: Tone = line.who === "you" ? "ink" : line.who === "varys" ? "brand" : "session";
        const pieces = wrap(line.text, inner - whoWidth - 1);
        for (const [index, piece] of pieces.entries()) {
          const who = index === 0 ? cell(line.who, whoWidth) : " ".repeat(whoWidth);
          body.push(`${paint(who, tone, true)} ${piece}`);
        }
      }
      if (body.length === 0) {
        body.push(
          paint(clip("Say “Hey Varys”, or type below. Try “what's running?”", inner), "quiet"),
        );
      }
    }
    // The latest lines sit just above the input, as in a chat.
    const shownBody = body.slice(-space);
    for (let blank = shownBody.length; blank < space; blank += 1) push();
    for (const line of shownBody) push(`${pad}${line}`);
  }

  // Input box at the foot, then the key hints.
  while (lines.length < rows - 4) push();
  lines.length = Math.max(0, rows - 4);
  // "│ › " and " │" around what is typed, with a block for the cursor.
  const room = inner - 6;
  const cursor = paint("█", "accent");
  const inside =
    frame.input === ""
      ? `${cursor} ${paint(cell(connected ? "just talk, or type here" : "", room - 2), "quiet")}`
      : `${tail(frame.input, room - 1)}${cursor}${" ".repeat(Math.max(0, room - 1 - width(tail(frame.input, room - 1))))}`;
  push(`${pad}${paint(`╭${"─".repeat(inner - 2)}╮`, "faint")}`);
  push(`${pad}${paint("│", "faint")} ${paint("›", "brand")} ${inside} ${paint("│", "faint")}`);
  push(`${pad}${paint(`╰${"─".repeat(inner - 2)}╯`, "faint")}`);

  const quit = frame.ownsVarys ? "esc stop Varys and quit" : "esc quit";
  const keys = connected
    ? `enter send · tab ${frame.pane === "log" ? "conversation" : "log"} · ${quit}`
    : frame.connection === "not running"
      ? "enter start · esc quit"
      : quit;
  const status = frame.notice ?? (connected && state.place.name !== "" ? state.place.name : "");
  const right = clip(status, Math.max(0, inner - width(keys) - 2));
  push(
    `${pad}${paint(keys, "quiet")}${" ".repeat(Math.max(1, inner - width(keys) - width(right)))}${paint(right, frame.notice === undefined ? "quiet" : "accent")}`,
  );
  return lines.slice(0, rows);
}

// The smaller panels of the terminal view: routines, devices, the camera picture, the day's tape.
import type { ViewState } from "../../control/control-protocol.js";
import { fixed, type Seg } from "./draw.js";
import type { RenderOptions } from "./frame.js";
import { pixelPair, type Tone } from "./text.js";
import { clock, dayClock } from "./words.js";

export function routinesBody(state: ViewState, now: number): Seg[][] {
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

export const roleWords = { microphone: "mic", camera: "cam", speaker: "out" } as const;

export function devicesBody(state: ViewState): Seg[][] {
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
      // Why Varys doesn't speak from the speaker picked for the place: it plays something.
      if (role === "speaker" && place.playing !== undefined) {
        rows.push([{ text: `       ${place.playing} is playing`, tone: "quiet" }]);
      }
    }
  }
  if (places.length === 0) rows.push([{ text: "No devices yet.", tone: "quiet" }]);
  const here = places.find((place) => place.id === state.place.id);
  if (here !== undefined && here.devices.camera?.on !== true && state.consoleUrl !== undefined) {
    // Not the link itself: copied over the box's lines, it would carry them along.
    rows.push([
      { text: "o", tone: "brand", bold: true },
      { text: " open the console for a camera", tone: "work" },
    ]);
  }
  rows.push([
    { text: "d", tone: "brand", bold: true },
    { text: " pick devices  ", tone: "quiet" },
    { text: "p", tone: "brand", bold: true },
    { text: " pair a phone", tone: "quiet" },
  ]);
  return rows;
}

export function eyeBody(state: ViewState, options: RenderOptions): Seg[][] {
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

type Mark = NonNullable<ViewState["today"]>[number];

const markLooks: Record<Mark["kind"], { tone: Tone; rank: number; word: string }> = {
  heard: { tone: "listen", rank: 0, word: "heard" },
  said: { tone: "speak", rank: 1, word: "said" },
  seen: { tone: "good", rank: 2, word: "seen" },
  done: { tone: "agent0", rank: 3, word: "agent done" },
};

const minute = 60_000;

/** The tape covers at least this long, so a minute of talk doesn't fill the whole line. */
const tapeMinMs = 5 * minute;

/** Round steps for the time labels, in minutes: they fall on times like 20:45 or 18:00. */
const labelSteps = [1, 2, 5, 10, 15, 30, 60, 120, 180, 240, 360];

/** Columns from one time label to the next: "20:45" and room to breathe. */
const labelGap = 12;

/** `at` rounded down to a whole step of the local clock: 20:51 by 15 minutes is 20:45. */
function roundDown(at: number, stepMinutes: number): number {
  const date = new Date(at);
  const minutes = date.getHours() * 60 + date.getMinutes();
  date.setHours(0, Math.floor(minutes / stepMinutes) * stepMinutes, 0, 0);
  return date.getTime();
}

/**
 * Where the tape starts and how far apart its labels are: from a round time just before the
 * first thing today, with the smallest round step whose labels still fit the width.
 */
function tapeScale(first: number, now: number, columns: number): { from: number; step: number } {
  const earliest = Math.min(first, now - tapeMinMs);
  for (const stepMinutes of labelSteps) {
    const from = roundDown(earliest, stepMinutes);
    const labels = (now - from) / (stepMinutes * minute);
    if (labels * labelGap <= columns) return { from, step: stepMinutes * minute };
  }
  const widest = labelSteps.at(-1) ?? 60;
  return { from: roundDown(earliest, widest), step: widest * minute };
}

export const tapeRows = 4;

/** The flow keeps at least this many rows; the tape only shows when it does. */
export const tapeFlowMin = 10;

/**
 * TODAY: a line from just before the first thing that happened today to now, so the day so far
 * fills the width whether it is ten minutes or twelve hours long. Each column is a stretch of
 * time with a dot for what happened in it; the most telling kind wins: an agent done, then
 * someone seen, then Varys speaking, then something heard. Clock times sit under it.
 */
export function tapeBody(marks: readonly Mark[], inner: number, now: number): Seg[][] {
  const columns = Math.max(1, inner);
  const { from, step } = tapeScale(marks[0]?.at ?? now, now, columns);
  const span = Math.max(1, now - from);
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
  // Clock times under the tape, on the round steps, where they fit before "now".
  const axis = Array.from({ length: columns }, () => " ");
  let lastEnd = -1;
  for (let at = from; at < now; at += step) {
    const column = Math.floor(((at - from) / span) * columns);
    const text = clock(at);
    if (column <= lastEnd || column + text.length > columns - 5) continue;
    for (let index = 0; index < text.length; index += 1) axis[column + index] = text[index] ?? " ";
    lastEnd = column + text.length;
  }
  axis.splice(columns - 3, 3, "n", "o", "w");
  return [tape, [{ text: axis.join(""), tone: "quiet" }]];
}

/** "TODAY · since 20:46" and how many of each kind, so the dots read without counting them. */
export function tapeTitle(marks: readonly Mark[], now: number): Seg[] {
  const first = marks.find((mark) => mark.at <= now)?.at ?? now;
  const legend: Seg[] = (["heard", "said", "seen", "done"] as const).flatMap((kind) => {
    const count = marks.filter((mark) => mark.kind === kind && mark.at <= now).length;
    return [
      { text: "  ● ", tone: markLooks[kind].tone },
      { text: `${markLooks[kind].word} `, tone: "faint" as Tone },
      { text: String(count), tone: (count === 0 ? "faint" : "ink") as Tone, bold: count > 0 },
    ];
  });
  return [
    { text: "TODAY", tone: "brand", bold: true },
    { text: ` · since ${clock(first)}`, tone: "faint" },
    ...legend,
  ];
}

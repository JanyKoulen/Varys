// The smaller panels of the terminal view: routines, devices, the camera picture, the day's tape.
import type { ViewState } from "../../control/control-protocol.js";
import { fixed, type Seg } from "./draw.js";
import type { RenderOptions } from "./frame.js";
import { pixelPair, type Tone } from "./text.js";
import { dayClock } from "./words.js";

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

export function devicesBody(state: ViewState, inner: number): Seg[][] {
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
    // Whole, over as many lines as it takes: the link carries the console's key.
    const width = Math.max(1, inner);
    for (let start = 0; start < state.consoleUrl.length; start += width) {
      rows.push([{ text: state.consoleUrl.slice(start, start + width), tone: "listen" }]);
    }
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

/** The tape covers at least this much of the day, so a quiet morning still reads as a day. */
const tapeMinMs = 3 * 3_600_000;

export const tapeRows = 4;

/** The flow keeps at least this many rows; the tape only shows when it does. */
export const tapeFlowMin = 10;

/**
 * TODAY: one line for the day so far, from the hour of the first thing that happened to now.
 * Each column is a stretch of time with a dot for what happened in it; the most telling
 * kind wins: an agent done, then someone seen, then Varys speaking, then something heard.
 */
export function tapeBody(marks: readonly Mark[], inner: number, now: number): Seg[][] {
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

export function tapeTitle(): Seg[] {
  const legend: Seg[] = (["heard", "said", "seen", "done"] as const).flatMap((kind) => [
    { text: "  ● ", tone: markLooks[kind].tone },
    { text: markLooks[kind].word, tone: "faint" as Tone },
  ]);
  return [{ text: "TODAY", tone: "brand", bold: true }, ...legend];
}

// The terminal view, laid out from a frame: header, panels, flow and foot, sized to the terminal.

import { agentsBody, openables, voiceLook } from "./agents.js";
import { bars, box, line, type Seg, sideBySide, spinner } from "./draw.js";
import { flowBody, flowFocus, nowLine } from "./flow.js";
import type { Connection, Frame, RenderOptions } from "./frame.js";
import { devicesOverlay, helpOverlay, pairingOverlay } from "./overlays.js";
import {
  devicesBody,
  eyeBody,
  roleWords,
  routinesBody,
  tapeBody,
  tapeFlowMin,
  tapeRows,
  tapeTitle,
} from "./panels.js";
import { agentTone, clip, gradient, type Paint, painter, type Tone, width } from "./text.js";
import { clock, tokens } from "./words.js";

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
      const focus = flowFocus(state, frame);
      const title: Seg[] =
        frame.pane === "log"
          ? [
              { text: "LOG", tone: "brand", bold: true },
              { text: " · tab for the flow", tone: "faint" },
            ]
          : focus !== undefined
            ? [
                { text: "FLOW", tone: "brand", bold: true },
                { text: " · only ", tone: "faint" },
                { text: focus, tone: agentTone(focus), bold: true },
                { text: " · pick varys for everything", tone: "faint" },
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

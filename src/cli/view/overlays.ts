// What opens over the terminal view: the pairing QR code, the keys, the devices picker.
import type { PlacesResponse } from "../../control/control-protocol.js";
import { box, fixed, type Seg } from "./draw.js";
import {
  type DevicePanel,
  type Frame,
  type Pairing,
  panelRoles,
  type RenderOptions,
} from "./frame.js";
import { type Paint, type Tone, width } from "./text.js";

/** Every key of the view, with what it does, for the `?` panel. */
const helpKeys: readonly [key: string, does: string][] = [
  ["↑ ↓", "pick a row in AGENTS; the flow then shows only that chat"],
  ["↵", "open the picked chat; on varys, today's chat with Varys"],
  ["n", "make a new routine, with Claude"],
  ["e", "change how Varys behaves, with Claude"],
  ["d", "pick the microphone, camera and speaker"],
  ["c", "switch to the next camera"],
  ["w", "turn this computer's own camera on or off"],
  ["o", "open the console in the browser, to turn a camera or microphone on there"],
  ["p", "pair a phone: shows a code to scan"],
  ["tab", "switch between the flow and Varys's log"],
  ["t", "change the colours"],
  ["esc", "press twice to quit"],
];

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

export function pairingOverlay(pairing: Pairing, options: RenderOptions, paint: Paint): string[] {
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
export function helpOverlay(frame: Frame, options: RenderOptions, paint: Paint): string[] {
  const w = Math.min(options.columns, 68);
  const keyWidth = 5;
  const body: Seg[][] = helpKeys.map(([key, does]) => [
    { text: fixed(key, keyWidth), tone: "brand", bold: true },
    {
      text:
        key === "esc" && frame.ownsVarys
          ? "press twice to quit and stop Varys: this view started it"
          : key === "esc"
            ? "press twice to quit this view; Varys keeps running"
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
export function devicesOverlay(panel: DevicePanel, options: RenderOptions, paint: Paint): string[] {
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
      // The chosen speaker plays something else, such as music: Varys speaks elsewhere meanwhile.
      const playing = role === "speaker" && place.playing !== undefined && chosen !== undefined;
      // A device the user chose that isn't there now: Varys uses another until it is.
      const off = chosen !== undefined && !playing && !means(chosen, using);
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
          : playing
            ? [{ text: `  playing, using ${using?.name ?? "nothing"}`, tone: "quiet" as Tone }]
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

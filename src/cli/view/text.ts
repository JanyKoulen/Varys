// Text for the terminal view: its colours and themes, how wide a line really is on screen (wide and
// combining characters, emoji), and cutting or wrapping lines to fit without breaking the terminal
// with stray control characters.

/** How many colours the terminal shows: none, the basic 16, 256, or any (24-bit). */
export type ColorLevel = "none" | "basic" | "256" | "true";

/** The view's looks: neon on black, an amber screen, or the terminal's own colours. */
export type Theme = "neon" | "amber" | "plain";
export const themes: readonly Theme[] = ["neon", "amber", "plain"];

/**
 * What a piece of text is, which decides its colour. Each colour means one thing: cyan
 * listening or ready, magenta speaking, amber working, green done or your turn, red needs you
 * or wrong; each agent keeps a colour of its own.
 */
export type Tone =
  | "brand"
  | "ink"
  | "listen"
  | "speak"
  | "work"
  | "good"
  | "bad"
  | "quiet"
  | "faint"
  | "frame"
  | "agent0"
  | "agent1"
  | "agent2"
  | "agent3"
  | "agent4"
  | "agent5";

type Rgb = readonly [number, number, number];

const basicCodes: Record<Tone, string> = {
  brand: "1;96",
  ink: "39",
  listen: "36",
  speak: "95",
  work: "33",
  good: "32",
  bad: "31",
  quiet: "90",
  faint: "90",
  frame: "34",
  agent0: "35",
  agent1: "94",
  agent2: "36",
  agent3: "95",
  agent4: "92",
  agent5: "93",
};

const palettes: Record<Exclude<Theme, "plain">, Record<Tone, Rgb>> = {
  neon: {
    brand: [0, 229, 255],
    ink: [216, 225, 255],
    listen: [0, 229, 255],
    speak: [255, 43, 214],
    work: [255, 176, 0],
    good: [57, 255, 136],
    bad: [255, 56, 96],
    quiet: [107, 115, 148],
    faint: [58, 64, 96],
    frame: [64, 78, 150],
    agent0: [180, 140, 255],
    agent1: [90, 169, 255],
    agent2: [45, 226, 196],
    agent3: [255, 122, 217],
    agent4: [184, 255, 90],
    agent5: [255, 157, 90],
  },
  amber: {
    brand: [255, 191, 0],
    ink: [255, 214, 140],
    listen: [255, 191, 0],
    speak: [255, 235, 160],
    work: [255, 140, 0],
    good: [255, 214, 80],
    bad: [255, 90, 40],
    quiet: [168, 112, 30],
    faint: [100, 64, 16],
    frame: [140, 90, 20],
    agent0: [255, 200, 100],
    agent1: [255, 180, 60],
    agent2: [240, 200, 120],
    agent3: [255, 160, 90],
    agent4: [230, 210, 110],
    agent5: [255, 170, 40],
  },
};

/** The nearest of the 256 colours: the 6×6×6 cube. */
function cube([r, g, b]: Rgb): number {
  const step = (value: number) =>
    value < 48 ? 0 : value < 115 ? 1 : Math.round((value - 35) / 40);
  return 16 + 36 * step(r) + 6 * step(g) + step(b);
}

/** Colours text for the terminal; the text's width is unchanged. */
export type Paint = (text: string, tone: Tone, bold?: boolean) => string;

/** The escape code that colours text `tone`, or "" when colour is off. */
function toneCode(level: ColorLevel, theme: Theme, tone: Tone): string {
  if (level === "none") return "";
  if (level === "basic" || theme === "plain") return basicCodes[tone];
  const rgb = palettes[theme][tone];
  return level === "true" ? `38;2;${rgb[0]};${rgb[1]};${rgb[2]}` : `38;5;${cube(rgb)}`;
}

export function painter(level: ColorLevel, theme: Theme = "neon"): Paint {
  return (text, tone, bold = false) => {
    const code = toneCode(level, theme, tone);
    if (code === "" || text === "") return text;
    return `\x1b[${bold && !code.startsWith("1;") ? `1;${code}` : code}m${text}\x1b[0m`;
  };
}

/** Text in a colour between two tones, character by character, e.g. for the name. */
export function gradient(
  text: string,
  from: Tone,
  to: Tone,
  level: ColorLevel,
  theme: Theme,
): string {
  if (level !== "true" || theme === "plain") return painter(level, theme)(text, from, true);
  const a = palettes[theme][from];
  const b = palettes[theme][to];
  const chars = [...text];
  return chars
    .map((char, index) => {
      const t = chars.length <= 1 ? 0 : index / (chars.length - 1);
      const mix = (i: 0 | 1 | 2) => Math.round(a[i] + (b[i] - a[i]) * t);
      return char === " " ? char : `\x1b[1;38;2;${mix(0)};${mix(1)};${mix(2)}m${char}`;
    })
    .join("")
    .concat("\x1b[0m");
}

/**
 * Two pixels of a grey picture in one character: the upper as the colour of "▀", the lower
 * as its background. Without colour, one character of a ramp from light to dark.
 */
export function pixelPair(upper: number, lower: number, level: ColorLevel, theme: Theme): string {
  if (level === "none" || level === "basic") {
    const ramp = " .:-=+*#%@";
    const value = (upper + lower) / 2;
    return ramp[Math.min(ramp.length - 1, Math.floor((value / 256) * ramp.length))] ?? " ";
  }
  const tint = (value: number): Rgb =>
    theme === "amber"
      ? [value, Math.round(value * 0.72), Math.round(value * 0.2)]
      : theme === "plain"
        ? [value, value, value]
        : [Math.round(value * 0.55), Math.round(value * 0.9), value];
  const code = (rgb: Rgb, ground: 38 | 48) =>
    level === "true"
      ? `${ground};2;${rgb[0]};${rgb[1]};${rgb[2]}`
      : `${ground};5;${232 + Math.min(23, Math.floor((rgb[1] / 256) * 24))}`;
  return `\x1b[${code(tint(upper), 38)};${code(tint(lower), 48)}m▀\x1b[0m`;
}

/** The colour an agent keeps, from its name. */
export function agentTone(name: string): Tone {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  return `agent${hash % 6}` as Tone;
}

/** Picks the colour level from the terminal's own report and NO_COLOR / FORCE_COLOR. */
export function colorLevel(depth: number, env: NodeJS.ProcessEnv): ColorLevel {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return "none";
  if (env.FORCE_COLOR === "0") return "none";
  if (depth >= 24) return "true";
  if (depth >= 8) return "256";
  if (depth >= 4) return "basic";
  return "none";
}

/** Escape sequences a terminal acts on: CSI (ESC [ …) and OSC (ESC ] … BEL or ESC \). */
// biome-ignore lint/suspicious/noControlCharactersInRegex: these are what it takes out
const escapes = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g;
/** C0 and C1 control characters, but tab and newline, which wrap and clip turn into spaces. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: these are what it takes out
const controls = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/**
 * `value` with every string in it made safe to show: text from agents, devices and Varys's own
 * output reaches the terminal, and a control code in it could move the cursor, clear the screen
 * or set the clipboard. Escape sequences go whole, so nothing of them is shown.
 */
export function withoutControls<T>(value: T): T {
  if (typeof value === "string") return value.replace(escapes, "").replace(controls, "") as T;
  if (Array.isArray(value)) return value.map(withoutControls) as T;
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, withoutControls(item)]),
    ) as T;
  }
  return value;
}

/** The text without colour codes (ESC [ … letter). */
function plain(text: string): string {
  let out = "";
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 27 && text[index + 1] === "[") {
      index += 2;
      while (index < text.length && !/[A-Za-z]/.test(text[index] ?? "")) index += 1;
      continue;
    }
    out += text[index];
  }
  return out;
}

/** Takes up two columns: wide East Asian characters and most emoji. */
function wide(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1faff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  );
}

/** Takes up no column: combining marks, joiners and variation selectors. */
function zero(code: number): boolean {
  return (
    (code >= 0x0300 && code <= 0x036f) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    code === 0x20e3
  );
}

function charWidth(char: string): number {
  const code = char.codePointAt(0) ?? 0;
  if (code < 0x20 || (code >= 0x7f && code < 0xa0)) return 0;
  if (zero(code)) return 0;
  return wide(code) ? 2 : 1;
}

/** Columns the text takes in the terminal, colour codes left out. */
export function width(text: string): number {
  let total = 0;
  for (const char of plain(text)) total += charWidth(char);
  return total;
}

/** Plain text cut to `columns`, ending in "…" when cut. */
export function clip(text: string, columns: number): string {
  if (columns <= 0) return "";
  const flat = text.replace(/\s+/g, " ");
  if (width(flat) <= columns) return flat;
  let out = "";
  let used = 0;
  for (const char of flat) {
    const w = charWidth(char);
    if (used + w > columns - 1) break;
    out += char;
    used += w;
  }
  return `${out.trimEnd()}…`;
}

/** Plain text cut to `columns` and padded with spaces to exactly that width. */
export function cell(text: string, columns: number, align: "left" | "right" = "left"): string {
  const cut = clip(text, columns);
  const gap = " ".repeat(Math.max(0, columns - width(cut)));
  return align === "left" ? cut + gap : gap + cut;
}

/** The last `columns` of plain text, starting with "…" when cut, e.g. for a long input line. */
export function tail(text: string, columns: number): string {
  if (width(text) <= columns) return text;
  const chars = [...text];
  let out = "";
  let used = 0;
  for (let index = chars.length - 1; index >= 0; index -= 1) {
    const char = chars.at(index) ?? "";
    const w = charWidth(char);
    if (used + w > columns - 1) break;
    out = char + out;
    used += w;
  }
  return `…${out}`;
}

/** Breaks plain text into lines of at most `columns`, at spaces where it can. */
export function wrap(text: string, columns: number): string[] {
  if (columns <= 0) return [];
  const lines: string[] = [];
  let line = "";
  for (const word of text.replace(/\s+/g, " ").trim().split(" ")) {
    let rest = word;
    while (width(rest) > columns) {
      // A word longer than the line, such as a URL, is broken where the line ends.
      if (line !== "") {
        lines.push(line);
        line = "";
      }
      let head = "";
      for (const char of rest) {
        if (width(head + char) > columns) break;
        head += char;
      }
      // A character wider than the whole line still gets a line, so the text moves on.
      if (head === "") head = [...rest][0] ?? "";
      lines.push(head);
      rest = rest.slice(head.length);
    }
    if (rest === "") continue;
    const next = line === "" ? rest : `${line} ${rest}`;
    if (width(next) <= columns) {
      line = next;
    } else {
      lines.push(line);
      line = rest;
    }
  }
  if (line !== "") lines.push(line);
  return lines;
}

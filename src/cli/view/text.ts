/** How many colours the terminal shows: none, the basic 16, or 256. */
export type ColorLevel = "none" | "basic" | "256";

/** What a piece of text is, which decides its colour. */
export type Tone =
  | "brand"
  | "ink"
  | "accent"
  | "good"
  | "warn"
  | "bad"
  | "quiet"
  | "faint"
  | "session";

const tones: Record<Tone, { basic: string; full: string }> = {
  brand: { basic: "1;94", full: "1;38;5;111" },
  ink: { basic: "39", full: "39" },
  accent: { basic: "36", full: "38;5;75" },
  good: { basic: "32", full: "38;5;114" },
  warn: { basic: "33", full: "38;5;214" },
  bad: { basic: "31", full: "38;5;203" },
  quiet: { basic: "90", full: "38;5;245" },
  faint: { basic: "90", full: "38;5;240" },
  session: { basic: "35", full: "38;5;183" },
};

/** Colours text for the terminal; the text's width is unchanged. */
export type Paint = (text: string, tone: Tone, bold?: boolean) => string;

export function painter(level: ColorLevel): Paint {
  return (text, tone, bold = false) => {
    if (level === "none" || text === "") return text;
    const code = level === "basic" ? tones[tone].basic : tones[tone].full;
    return `\x1b[${bold && !code.startsWith("1") ? `1;${code}` : code}m${text}\x1b[0m`;
  };
}

/** Picks the colour level from the terminal's own report and NO_COLOR / FORCE_COLOR. */
export function colorLevel(depth: number, env: NodeJS.ProcessEnv): ColorLevel {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return "none";
  if (env.FORCE_COLOR === "0") return "none";
  if (depth >= 8) return "256";
  if (depth >= 4) return "basic";
  return "none";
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

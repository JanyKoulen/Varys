// Drawing for the terminal view: lines from coloured pieces, boxes, columns side by side.
import { clip, type Paint, type Tone, width } from "./text.js";

/** A piece of a line: plain text in a tone, or text already coloured, with its width. */
export type Seg = { text: string; tone?: Tone; bold?: boolean } | { raw: string; w: number };

/** Eight heights, low to high, for levels such as the microphone's. */
export const bars = "▁▂▃▄▅▆▇█";

/** A spinner, one frame per tick. */
export const spinner = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

/** The segments as one line exactly `w` columns wide: cut where they run out, then padded. */
export function line(segs: readonly Seg[], w: number, paint: Paint): string {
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
export function fixed(text: string, w: number): string {
  const cut = clip(text, w);
  return cut + " ".repeat(Math.max(0, w - width(cut)));
}

/** A panel: a rounded frame `w` wide with its title in the top edge, around `body` lines. */
export function box(title: Seg[], body: readonly Seg[][], w: number, paint: Paint): string[] {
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

/** Lays out boxes side by side: each column is `w` wide; shorter columns are padded. */
export function sideBySide(columns: { lines: string[]; w: number }[], gap: number): string[] {
  const height = Math.max(...columns.map((column) => column.lines.length));
  const out: string[] = [];
  for (let index = 0; index < height; index += 1) {
    out.push(
      columns.map((column) => column.lines[index] ?? " ".repeat(column.w)).join(" ".repeat(gap)),
    );
  }
  return out;
}

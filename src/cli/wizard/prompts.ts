import {
  type ColorLevel,
  type Paint,
  painter,
  type Tone,
  width,
  withoutControls,
  wrap,
} from "../view/text.js";

/** The terminal the wizard talks through; `process.stdin` and `process.stdout` in use. */
export interface WizardInput {
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  off(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  setRawMode?(mode: boolean): unknown;
  resume(): unknown;
  pause(): unknown;
}

export interface WizardOutput {
  write(text: string): unknown;
  columns?: number;
}

/** Ctrl+C: the user wants out of the whole wizard. */
export class WizardCancelled extends Error {
  constructor() {
    super("Setup stopped.");
    this.name = "WizardCancelled";
  }
}

/** What Esc gives back from a prompt: the user skips this step. */
export const skipped: unique symbol = Symbol("skipped");
export type Skipped = typeof skipped;

export interface Choice<T> {
  value: T;
  label: string;
  /** One line beside the label, e.g. what it costs. */
  detail?: string;
}

/** A key as read from the raw terminal. */
export type WizardKey =
  | { name: "up" | "down" | "enter" | "escape" | "backspace" | "cancel" }
  | { name: "text"; text: string };

/** The keys in one chunk of raw terminal input; a paste arrives as one chunk of text. */
export function readKeys(chunk: string): WizardKey[] {
  const keys: WizardKey[] = [];
  let text = "";
  const flush = () => {
    if (text !== "") keys.push({ name: "text", text });
    text = "";
  };
  // Terminals wrap a paste in these markers when bracketed paste is on.
  const input = chunk.replaceAll("\x1b[200~", "").replaceAll("\x1b[201~", "");
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index] ?? "";
    if (char === "\x1b") {
      flush();
      const next = input.slice(index + 1, index + 3);
      if (next === "[A" || next === "OA") {
        keys.push({ name: "up" });
        index += 2;
      } else if (next === "[B" || next === "OB") {
        keys.push({ name: "down" });
        index += 2;
      } else if (input[index + 1] === "[" || input[index + 1] === "O") {
        // Another arrow or function key: skip its letters.
        index += 2;
        while (index < input.length && !/[A-Za-z~]/.test(input[index] ?? "")) index += 1;
      } else {
        keys.push({ name: "escape" });
      }
    } else if (char === "\r" || char === "\n") {
      flush();
      keys.push({ name: "enter" });
      // A pasted line ends in "\r\n"; count it once.
      if (char === "\r" && input[index + 1] === "\n") index += 1;
    } else if (char === "\x7f" || char === "\b") {
      flush();
      keys.push({ name: "backspace" });
    } else if (char === "\x03" || char === "\x04") {
      flush();
      keys.push({ name: "cancel" });
    } else if (char >= " ") {
      text += char;
    }
  }
  flush();
  return keys;
}

export interface Prompter {
  paint: Paint;
  /** A line of text, wrapped to the terminal, with a tone; "· " at its start makes it a list item. */
  say(text: string, tone?: Tone): void;
  /** "✓ text" in green. */
  done(text: string): void;
  /** "! text" in red, with what to do on the next line. */
  problem(text: string, fix?: string): void;
  /** "- text", quietly. */
  note(text: string): void;
  /** A step's heading, e.g. "Which voice should Varys use?". */
  heading(text: string, step?: string): void;
  select<T>(question: string, choices: Choice<T>[], initial?: number): Promise<T | Skipped>;
  /** Typed text shown as dots; Enter with nothing typed skips. */
  secret(question: string): Promise<string | Skipped>;
  /** A line of text; Enter keeps `fallback`. */
  text(question: string, fallback?: string): Promise<string | Skipped>;
  /** Waits for Enter (true) or Esc (false). */
  enter(question: string): Promise<boolean>;
  /**
   * Shows `text` until `task` resolves, or Esc skips. `live` adds a line redrawn a few times a
   * second, e.g. the microphone's level.
   */
  wait<T>(
    text: string,
    task: (signal: AbortSignal) => Promise<T>,
    live?: () => string,
  ): Promise<T | Skipped>;
  /** A progress bar on one line, redrawn in place. */
  progress(label: string): {
    update(done: number, total: number): void;
    end(text: string, ok?: boolean): void;
  };
  close(): void;
}

const indent = "  ";

/**
 * Small question prompts on the raw terminal, drawn line by line so the answers stay on screen
 * after each step. Esc skips a question; Ctrl+C stops the wizard.
 */
export function createPrompter(input: WizardInput, output: WizardOutput, level: ColorLevel) {
  const paint = painter(level);
  const columns = () => Math.max(40, Math.min(output.columns || 80, 100));
  const write = (text: string) => output.write(text);
  let raw = false;

  const lines = (text: string, tone: Tone) => {
    // What setup says includes Varys's own output, so it is made safe to show here.
    for (const line of wrap(withoutControls(text), columns() - indent.length * 2)) {
      write(`${indent}${paint(line, tone)}\n`);
    }
  };

  /** A line after a mark such as ✓ or !, wrapped so longer text lines up under its start. */
  const marked = (mark: string, text: string, tone: Tone) => {
    const [first = "", ...rest] = wrap(withoutControls(text), columns() - indent.length * 2 - 2);
    write(`${indent}${mark} ${paint(first, tone)}\n`);
    for (const line of rest) write(`${indent}  ${paint(line, tone)}\n`);
  };

  /** Reads keys until `handle` returns a value. */
  function readUntil<T>(handle: (key: WizardKey) => T | undefined): Promise<T> {
    return listen(handle) as Promise<T>;
  }

  /** Reads keys until `handle` returns a value, or `signal` aborts (then undefined). */
  function listen<T>(
    handle: (key: WizardKey) => T | undefined,
    signal?: AbortSignal,
  ): Promise<T | undefined> {
    if (!raw) {
      input.setRawMode?.(true);
      raw = true;
    }
    input.resume();
    return new Promise<T | undefined>((resolve, reject) => {
      // Stops reading when the caller no longer needs a key.
      signal?.addEventListener("abort", () => {
        input.off("data", listener);
        input.pause();
        resolve(undefined);
      });
      const listener = (chunk: Buffer | string) => {
        for (const key of readKeys(String(chunk))) {
          if (key.name === "cancel") {
            input.off("data", listener);
            reject(new WizardCancelled());
            return;
          }
          const result = handle(key);
          if (result !== undefined) {
            input.off("data", listener);
            input.pause();
            resolve(result);
            return;
          }
        }
      };
      input.on("data", listener);
    });
  }

  /** Redraws the `count` lines a prompt drew last, in place. */
  const redraw = (count: number, next: string[]) => {
    if (count > 0) write(`\x1b[${count}F`);
    for (const line of next) write(`\x1b[2K${line}\n`);
    // Clears what the old drawing had below the new one.
    write("\x1b[J");
  };

  const prompter: Prompter = {
    paint,
    // A list item ("· …") wraps under its text, not under the dot.
    say: (text, tone = "ink") =>
      text.startsWith("· ") ? marked(paint("·", tone), text.slice(2), tone) : lines(text, tone),
    done: (text) => marked(paint("✓", "good", true), text, "ink"),
    problem(text, fix) {
      marked(paint("!", "bad", true), text, "ink");
      if (fix !== undefined) lines(`  ${fix}`, "quiet");
    },
    note: (text) => marked(paint("-", "quiet"), text, "quiet"),
    heading(text, step) {
      const right = step === undefined ? "" : paint(step, "quiet");
      const gap = Math.max(2, columns() - indent.length - width(text) - width(step ?? "") - 2);
      write(`\n${indent}${paint(text, "brand", true)}${" ".repeat(gap)}${right}\n`);
    },

    async select(question, choices, initial = 0) {
      if (question !== "") lines(question, "ink");
      let at = Math.min(Math.max(0, initial), choices.length - 1);
      const labelWidth = Math.max(...choices.map((choice) => width(choice.label)));
      const view = () =>
        choices.map((choice, index) => {
          const mark = index === at ? paint("›", "brand", true) : " ";
          const label = choice.label + " ".repeat(labelWidth - width(choice.label));
          const detail = choice.detail === undefined ? "" : `  ${paint(choice.detail, "quiet")}`;
          return `${indent}${mark} ${paint(label, index === at ? "brand" : "ink", index === at)}${detail}`;
        });
      const hint = `${indent}${paint("↑↓ to choose, Enter to pick, Esc to skip", "faint")}`;
      redraw(0, [...view(), hint]);
      const result = await readUntil<{ value: (typeof choices)[number]["value"] | Skipped }>(
        (key) => {
          if (key.name === "up") at = (at - 1 + choices.length) % choices.length;
          else if (key.name === "down") at = (at + 1) % choices.length;
          else if (key.name === "enter") return { value: choices[at]?.value as never };
          else if (key.name === "escape") return { value: skipped };
          else return undefined;
          redraw(choices.length + 1, [...view(), hint]);
          return undefined;
        },
      );
      // Leaves only the pick on screen.
      const picked = result.value === skipped ? "skipped" : (choices[at]?.label ?? "");
      redraw(choices.length + 1, [`${indent}${paint("›", "brand", true)} ${paint(picked, "ink")}`]);
      return result.value;
    },

    async secret(question) {
      let typed = "";
      const line = () =>
        `${indent}${paint(question, "ink")} ${paint("•".repeat(Math.min(typed.length, 40)), "brand")}`;
      redraw(0, [line()]);
      const result = await readUntil<{ value: string | Skipped }>((key) => {
        if (key.name === "enter") return { value: typed.trim() === "" ? skipped : typed.trim() };
        if (key.name === "escape") return { value: skipped };
        if (key.name === "backspace") typed = typed.slice(0, -1);
        else if (key.name === "text") typed += key.text;
        else return undefined;
        redraw(1, [line()]);
        return undefined;
      });
      return result.value;
    },

    async text(question, fallback) {
      let typed = "";
      const shown = () =>
        typed === "" && fallback !== undefined ? paint(fallback, "faint") : paint(typed, "brand");
      const line = () => `${indent}${paint(question, "ink")} ${shown()}`;
      redraw(0, [line()]);
      const result = await readUntil<{ value: string | Skipped }>((key) => {
        if (key.name === "enter") {
          const value = typed.trim() === "" ? fallback : typed.trim();
          return { value: value === undefined || value === "" ? skipped : value };
        }
        if (key.name === "escape") return { value: skipped };
        if (key.name === "backspace") typed = typed.slice(0, -1);
        else if (key.name === "text") typed += key.text;
        else return undefined;
        redraw(1, [line()]);
        return undefined;
      });
      return result.value;
    },

    async enter(question) {
      write(`${indent}${paint(question, "ink")}\n`);
      return readUntil<boolean>((key) =>
        key.name === "enter" ? true : key.name === "escape" ? false : undefined,
      );
    },

    async wait<T>(text: string, task: (signal: AbortSignal) => Promise<T>, live?: () => string) {
      const stop = new AbortController();
      const view = () => [
        `${indent}${paint("…", "listen", true)} ${paint(text, "ink")}  ${paint("(Esc to skip)", "faint")}`,
        ...(live === undefined ? [] : [`${indent}  ${live()}`]),
      ];
      const shown = view();
      redraw(0, shown);
      const timer =
        live === undefined ? undefined : setInterval(() => redraw(shown.length, view()), 100);
      const skip = listen<Skipped>(
        (key) => (key.name === "escape" ? skipped : undefined),
        stop.signal,
      );
      try {
        return await Promise.race<T | Skipped>([
          task(stop.signal),
          skip.then((key) => {
            stop.abort();
            return (key ?? skipped) as Skipped;
          }),
        ]);
      } finally {
        clearInterval(timer);
        stop.abort();
        redraw(shown.length, []);
      }
    },

    progress(label) {
      let drawn = false;
      const bar = (done: number, total: number) => {
        const share = total > 0 ? Math.min(1, done / total) : 0;
        const size = 20;
        const full = Math.round(share * size);
        const megabytes = (bytes: number) => Math.round(bytes / 1e6);
        return `${indent}${paint("↓", "listen")} ${paint(label, "ink")}  ${paint("█".repeat(full), "brand")}${paint("░".repeat(size - full), "faint")}  ${paint(`${megabytes(done)} of ${megabytes(total)} MB`, "quiet")}`;
      };
      return {
        update(done, total) {
          redraw(drawn ? 1 : 0, [bar(done, total)]);
          drawn = true;
        },
        end(text, ok = true) {
          const mark = ok ? paint("✓", "good", true) : paint("!", "bad", true);
          redraw(drawn ? 1 : 0, [`${indent}${mark} ${paint(text, "ink")}`]);
          drawn = false;
        },
      };
    },

    close() {
      if (raw) input.setRawMode?.(false);
      raw = false;
      input.pause();
    },
  };
  return prompter;
}

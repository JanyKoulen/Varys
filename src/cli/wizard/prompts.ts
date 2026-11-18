import {
  type ColorLevel,
  clip,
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
  /** How many lines the terminal shows; a step folds only while all of it is on screen. */
  rows?: number;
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
  /** Shown greyed out and passed over, e.g. an agent that isn't installed. */
  disabled?: boolean;
}

/** A row of a live list of switches: one switch as it is now. */
export interface Toggle<T> {
  value: T;
  /** Starts a group of rows under this heading, e.g. "To hear and see you". */
  group?: string;
  label: string;
  /** On, off, or not known yet: what its mark shows. */
  state: "on" | "off" | "unknown";
  /** Its state in a word or two, e.g. "on" or "not asked". */
  status: string;
  /** Why it matters, in one short sentence. */
  detail: string;
  /** What Enter does on it, e.g. "Enter asks macOS"; without one, the arrows pass it over. */
  action?: string;
  /** What the user is waiting on while that runs, e.g. "Answer macOS's question". */
  busy?: string;
}

export interface TogglesOptions<T> {
  /** The rows, read again for each drawing. */
  rows: () => Toggle<T>[];
  /** Does what Enter on a row does. It draws nothing itself; Esc aborts `signal`. */
  act: (value: T, signal: AbortSignal) => Promise<void>;
  /** Reads the switches again; runs every second while the list is up. */
  refresh?: () => Promise<void>;
  /** The last row, which leaves the list, e.g. "Continue". */
  leave: string;
}

/** The next choice from `at` that can be picked, going `step` (1 or -1), wrapping around. */
function nextOpen(choices: readonly Choice<unknown>[], at: number, step: 1 | -1): number {
  for (let tried = 1; tried <= choices.length; tried += 1) {
    const index = (at + step * tried + choices.length * tried) % choices.length;
    if (choices[index]?.disabled !== true) return index;
  }
  return at;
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
  /** The opening line, with Varys's name; setup starts with it. */
  intro(tagline: string): void;
  /** The closing line; the steps above it stay as they are. */
  outro(text: string, tone?: Tone): void;
  /**
   * Starts a step, e.g. "Which voice should Varys use?". The step before it folds into its
   * heading and its results (✓, !, - and the answers picked), so finished steps take little room.
   */
  heading(text: string, step?: string): void;
  /** A line of text, wrapped to the terminal, with a tone; "· " at its start makes it a list item. */
  say(text: string, tone?: Tone): void;
  /** "✓ text" in green. */
  done(text: string): void;
  /** "! text" in red, with what to do on the next line. */
  problem(text: string, fix?: string): void;
  /** "- text", quietly. */
  note(text: string): void;
  select<T>(question: string, choices: Choice<T>[], initial?: number): Promise<T | Skipped>;
  /** Space ticks and unticks, Enter takes what is ticked (possibly nothing), Esc skips. */
  multiSelect<T>(question: string, choices: Choice<T>[], ticked?: T[]): Promise<T[] | Skipped>;
  /**
   * A live list of switches. Enter acts on a row and the list stays, drawn again as the rows
   * change, e.g. when the user comes back from System Settings. Enter on the last row, or Esc,
   * leaves it. It leaves nothing on screen: the step says what came of it.
   */
  toggles<T>(options: TogglesOptions<T>): Promise<void>;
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

/** A line on screen; `keep` lines stay when their step folds. */
interface Row {
  text: string;
  keep: boolean;
}

const spinner = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/**
 * Small question prompts on the raw terminal, drawn down one rail the way the setups of
 * OpenClaw and OpenCode are: ┌ Varys, ◆ the step at hand, ◇ the steps done, └ the end. Answers
 * stay on screen; a finished step folds to its results. Esc skips a question; Ctrl+C stops the
 * wizard.
 */
export function createPrompter(input: WizardInput, output: WizardOutput, level: ColorLevel) {
  const paint = painter(level);
  const columns = () => Math.max(40, Math.min(output.columns || 80, 100));
  /** Room for text after the rail and its gap. */
  const room = () => columns() - 5;
  const rail = () => `${paint("│", "faint")}  `;
  const write = (text: string) => output.write(text);
  let raw = false;

  // The step being drawn: its heading and the rows under it, so that it can fold when done.
  let step: { text: string } | undefined;
  let rows: Row[] = [];

  // After the intro, a bare rail before the next lines; a heading or the outro brings its own.
  let railDue = false;
  const bareRail = () => {
    if (railDue) write(`${paint("│", "faint")}\n`);
    railDue = false;
  };

  const emit = (...next: Row[]) => {
    bareRail();
    for (const row of next) write(`${row.text}\n`);
    rows.push(...next);
  };

  /** Redraws the last `count` rows in place. */
  const replace = (count: number, next: Row[]) => {
    if (count > 0) write(`\x1b[${count}F`);
    for (const row of next) write(`\x1b[2K${row.text}\n`);
    // Clears what the old drawing had below the new one.
    write("\x1b[J");
    rows.splice(rows.length - count, count, ...next);
  };

  /** Folds the step at hand into its heading and the rows it keeps, if all of it is on screen. */
  const fold = () => {
    const height = rows.length + 1;
    if (step !== undefined && height < (output.rows ?? Number.POSITIVE_INFINITY) - 1) {
      write(`\x1b[${height}F\x1b[J`);
      write(`${paint("◇", "good")}  ${paint(step.text, "quiet")}\n`);
      for (const row of rows) if (row.keep) write(`${row.text}\n`);
    }
    step = undefined;
    rows = [];
  };

  /** Text on the rail, wrapped; what setup says includes Varys's own output, so it is made safe. */
  const lines = (text: string, tone: Tone, keep = false): Row[] =>
    wrap(withoutControls(text), room()).map((line) => ({
      text: `${rail()}${paint(line, tone)}`,
      keep,
    }));

  /** A line after a mark such as ✓ or !, wrapped so longer text lines up under its start. */
  const marked = (mark: string, text: string, tone: Tone, keep: boolean): Row[] => {
    const [first = "", ...rest] = wrap(withoutControls(text), room() - 2);
    return [
      { text: `${rail()}${mark} ${paint(first, tone)}`, keep },
      ...rest.map((line) => ({ text: `${rail()}  ${paint(line, tone)}`, keep })),
    ];
  };

  /**
   * A choice's row, cut to the terminal so that it stays one line and redraws cleanly. `pointer`
   * marks the row the arrows are on, in a list where the mark itself says ticked or not.
   */
  /**
   * A choice: its mark, its label and its detail beside it, or, when `stacked`, the detail on a
   * line of its own under the label, for lists whose details don't fit beside their labels.
   */
  const choiceRows = (
    choice: Choice<unknown>,
    labelWidth: number,
    mark: string,
    { bright = false, pointer = false, stacked = false } = {},
  ): Row[] => {
    const tone: Tone = choice.disabled === true ? "faint" : bright ? "ink" : "quiet";
    const detailTone: Tone = choice.disabled === true ? "faint" : "quiet";
    const label = choice.label + " ".repeat(labelWidth - width(choice.label));
    const lead = pointer ? `${paint("│", "faint")} ${paint("›", "brand")}` : rail();
    const text = withoutControls(choice.detail ?? "");
    if (stacked) {
      const row = { text: `${lead}${mark} ${paint(choice.label, tone, bright)}`, keep: false };
      if (text === "") return [row];
      return [
        row,
        { text: `${rail()}  ${paint(clip(text, room() - 2), detailTone)}`, keep: false },
      ];
    }
    const detail = clip(text, room() - 4 - labelWidth);
    return [
      {
        text: `${lead}${mark} ${paint(label, tone, bright)}${detail === "" ? "" : `  ${paint(detail, detailTone)}`}`,
        keep: false,
      },
    ];
  };

  /** Whether some choice's detail doesn't fit beside the labels, so every detail goes under. */
  const stackedList = (choices: readonly Choice<unknown>[], labelWidth: number) =>
    choices.some((choice) => width(choice.detail ?? "") > room() - 4 - labelWidth);

  const hint = (text: string): Row => ({ text: `${rail()}${paint(text, "faint")}`, keep: false });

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

  /** What a question leaves on screen once answered: the answer, kept when the step folds. */
  const answered = (question: string, answer: string): Row => ({
    text: `${rail()}${paint("›", "quiet")} ${paint(answer, "ink")}`,
    // An answer under a question of its own means little without it, and the lines after it
    // say what came of it; an answer to the step's own question is what the step folds to.
    keep: question === "",
  });

  const prompter: Prompter = {
    paint,
    intro(tagline) {
      fold();
      write(
        `${paint("┌", "faint")}  ${paint("▓▒░ V A R Y S ░▒▓", "brand", true)}  ${paint(tagline, "quiet")}\n`,
      );
      railDue = true;
    },
    outro(text, tone = "good") {
      fold();
      railDue = false;
      write(`${paint("│", "faint")}\n`);
      const [first = "", ...rest] = wrap(withoutControls(text), room());
      write(`${paint("└", "faint")}  ${paint(first, tone, true)}\n`);
      for (const line of rest) write(`   ${paint(line, tone, true)}\n`);
    },
    heading(text, label) {
      fold();
      railDue = false;
      write(`${paint("│", "faint")}\n`);
      const right = label === undefined ? "" : paint(label, "quiet");
      const gap = Math.max(2, columns() - 3 - width(text) - width(label ?? ""));
      write(
        `${paint("◆", "brand", true)}  ${paint(text, "ink", true)}${" ".repeat(gap)}${right}\n`,
      );
      step = { text };
    },
    // A list item ("· …") wraps under its text, not under the dot.
    say: (text, tone = "ink") =>
      emit(
        ...(text.startsWith("· ")
          ? marked(paint("·", tone), text.slice(2), tone, false)
          : lines(text, tone)),
      ),
    done: (text) => emit(...marked(paint("✓", "good", true), text, "ink", true)),
    problem(text, fix) {
      emit(...marked(paint("!", "bad", true), text, "ink", true));
      if (fix !== undefined) emit(...lines(`  ${fix}`, "quiet", true));
    },
    note: (text) => emit(...marked(paint("-", "quiet"), text, "quiet", true)),

    async select(question, choices, initial = 0) {
      if (question !== "") emit(...lines(question, "ink"));
      let at = Math.min(Math.max(0, initial), choices.length - 1);
      if (choices[at]?.disabled === true) at = nextOpen(choices, at, 1);
      const labelWidth = Math.max(...choices.map((choice) => width(choice.label)));
      const stacked = stackedList(choices, labelWidth);
      const view = () => [
        ...choices.flatMap((choice, index) =>
          choiceRows(
            choice,
            labelWidth,
            choice.disabled === true
              ? paint("–", "faint")
              : index === at
                ? paint("●", "brand")
                : paint("○", "faint"),
            { bright: index === at, stacked },
          ),
        ),
        hint("↑↓ to choose · Enter picks · Esc skips"),
      ];
      let drawn = view();
      emit(...drawn);
      const result = await readUntil<{ value: (typeof choices)[number]["value"] | Skipped }>(
        (key) => {
          if (key.name === "up") at = nextOpen(choices, at, -1);
          else if (key.name === "down") at = nextOpen(choices, at, 1);
          else if (key.name === "enter") return { value: choices[at]?.value as never };
          else if (key.name === "escape") return { value: skipped };
          else return undefined;
          const next = view();
          replace(drawn.length, next);
          drawn = next;
          return undefined;
        },
      );
      const picked = result.value === skipped ? "skipped" : (choices[at]?.label ?? "");
      replace(drawn.length, [answered(question, picked)]);
      return result.value;
    },

    async multiSelect(question, choices, ticked = []) {
      if (question !== "") emit(...lines(question, "ink"));
      const on = new Set(
        choices.flatMap((choice, index) =>
          choice.disabled !== true && ticked.includes(choice.value) ? [index] : [],
        ),
      );
      let at = choices[0]?.disabled === true ? nextOpen(choices, 0, 1) : 0;
      const labelWidth = Math.max(...choices.map((choice) => width(choice.label)));
      const stacked = stackedList(choices, labelWidth);
      const view = () => [
        ...choices.flatMap((choice, index) =>
          choiceRows(
            choice,
            labelWidth,
            choice.disabled === true
              ? paint("–", "faint")
              : on.has(index)
                ? paint("◼", "brand")
                : paint("◻", "faint"),
            { bright: on.has(index), pointer: index === at, stacked },
          ),
        ),
        hint("↑↓ to move · Space ticks · Enter takes the ticked ones · Esc skips"),
      ];
      const tickedValues = () =>
        choices.filter((_, index) => on.has(index)).map((choice) => choice.value);
      let drawn = view();
      emit(...drawn);
      const result = await readUntil<{ value: (typeof choices)[number]["value"][] | Skipped }>(
        (key) => {
          if (key.name === "up") at = nextOpen(choices, at, -1);
          else if (key.name === "down") at = nextOpen(choices, at, 1);
          else if (key.name === "text" && key.text.includes(" ")) {
            if (choices[at]?.disabled === true) return undefined;
            if (on.has(at)) on.delete(at);
            else on.add(at);
          } else if (key.name === "enter") return { value: tickedValues() };
          else if (key.name === "escape") return { value: skipped };
          else return undefined;
          const next = view();
          replace(drawn.length, next);
          drawn = next;
          return undefined;
        },
      );
      const labels = choices.filter((_, index) => on.has(index)).map((choice) => choice.label);
      const picked = result.value === skipped ? "skipped" : labels.join(", ") || "none";
      replace(drawn.length, [answered(question, picked)]);
      return result.value;
    },

    async toggles<T>({ rows, act, refresh, leave }: TogglesOptions<T>) {
      /** The row the arrows are on; one past the last is the row that leaves. */
      let at: number | undefined;
      let busy: { text: string; stop: AbortController } | undefined;
      let frame = 0;
      const marks = {
        on: paint("●", "good"),
        off: paint("○", "faint"),
        unknown: paint("◌", "work"),
      };
      const view = (): Row[] => {
        const list = rows();
        // It starts on the first switch that still wants turning on, and once a switch is
        // done with, it goes on to the next one that has something to do.
        const from = at ?? 0;
        const next = list.findIndex(
          (row, index) =>
            index >= from && row.action !== undefined && (at !== undefined || row.state !== "on"),
        );
        if (at === undefined || (at < list.length && list[at]?.action === undefined)) {
          at = next < 0 ? list.length : next;
        }
        // Names in one column, states in the next, why after them.
        const nameWidth = Math.max(...list.map((row) => width(row.label)));
        const named = list.map((row) => ({
          ...row,
          label: `${row.label}${" ".repeat(nameWidth - width(row.label))}  ${row.status}`,
        }));
        const labelWidth = Math.max(...named.map((row) => width(row.label)));
        const picked = list[at];
        const status = busy
          ? {
              text: `${rail()}${paint(spinner[frame % spinner.length] ?? "…", "work")} ${paint(busy.text, "ink")}  ${paint("Esc stops waiting", "faint")}`,
              keep: false,
            }
          : hint(`${picked?.action ?? "Enter continues"} · ↑↓ to move · Esc continues`);
        return [
          ...named.flatMap((row, index) => [
            ...(row.group === undefined
              ? []
              : [{ text: `${rail()}${paint(row.group, "quiet")}`, keep: false }]),
            ...choiceRows(row, labelWidth, marks[row.state], {
              bright: index === at,
              pointer: index === at,
            }),
          ]),
          { text: rail(), keep: false },
          ...choiceRows({ value: leave, label: leave }, width(leave), paint("→", "brand"), {
            bright: at === list.length,
            pointer: at === list.length,
          }),
          status,
        ];
      };
      let drawn = view();
      emit(...drawn);
      let up = true;
      const draw = () => {
        // A check or an action that ends after the list is gone draws nothing.
        if (!up) return;
        const next = view();
        replace(drawn.length, next);
        drawn = next;
      };
      let reading = false;
      const timer = setInterval(() => {
        frame += 1;
        if (busy !== undefined) draw();
        // Every second, the switches are read again: the user may have changed one meanwhile.
        if (frame % 10 !== 0 || reading || refresh === undefined) return;
        reading = true;
        refresh()
          .catch(() => {})
          .finally(() => {
            reading = false;
            draw();
          });
      }, 100);
      const move = (step: 1 | -1) => {
        const list = rows();
        let next = at ?? list.length;
        do next = (next + step + list.length + 1) % (list.length + 1);
        while (next !== list.length && list[next]?.action === undefined);
        at = next;
      };
      try {
        await readUntil<true>((key) => {
          if (busy !== undefined) {
            if (key.name === "escape") busy.stop.abort();
            return undefined;
          }
          const row = at === undefined ? undefined : rows()[at];
          if (key.name === "escape") return true;
          if (key.name === "enter") {
            if (row?.action === undefined) return true;
            const stop = new AbortController();
            busy = { text: row.busy ?? "Working on it…", stop };
            act(row.value, stop.signal)
              .catch(() => {})
              .finally(() => {
                busy = undefined;
                draw();
              });
          } else if (key.name === "up") move(-1);
          else if (key.name === "down") move(1);
          else return undefined;
          draw();
          return undefined;
        });
      } finally {
        up = false;
        clearInterval(timer);
        busy?.stop.abort();
        replace(drawn.length, []);
      }
    },

    async secret(question) {
      let typed = "";
      const line = () => ({
        text: `${rail()}${paint(question, "ink")} ${paint("•".repeat(Math.min(typed.length, 40)), "brand")}`,
        keep: false,
      });
      emit(line());
      const result = await readUntil<{ value: string | Skipped }>((key) => {
        if (key.name === "enter") return { value: typed.trim() === "" ? skipped : typed.trim() };
        if (key.name === "escape") return { value: skipped };
        if (key.name === "backspace") typed = typed.slice(0, -1);
        else if (key.name === "text") typed += key.text;
        else return undefined;
        replace(1, [line()]);
        return undefined;
      });
      return result.value;
    },

    async text(question, fallback) {
      let typed = "";
      const shown = () =>
        typed === "" && fallback !== undefined ? paint(fallback, "faint") : paint(typed, "brand");
      const line = () => ({ text: `${rail()}${paint(question, "ink")} ${shown()}`, keep: false });
      emit(line());
      const result = await readUntil<{ value: string | Skipped }>((key) => {
        if (key.name === "enter") {
          const value = typed.trim() === "" ? fallback : typed.trim();
          return { value: value === undefined || value === "" ? skipped : value };
        }
        if (key.name === "escape") return { value: skipped };
        if (key.name === "backspace") typed = typed.slice(0, -1);
        else if (key.name === "text") typed += key.text;
        else return undefined;
        replace(1, [line()]);
        return undefined;
      });
      return result.value;
    },

    async enter(question) {
      emit(...lines(question, "ink"));
      return readUntil<boolean>((key) =>
        key.name === "enter" ? true : key.name === "escape" ? false : undefined,
      );
    },

    async wait<T>(text: string, task: (signal: AbortSignal) => Promise<T>, live?: () => string) {
      const stop = new AbortController();
      let frame = 0;
      const view = (): Row[] => [
        {
          text: `${rail()}${paint(spinner[frame % spinner.length] ?? "…", "work")} ${paint(text, "ink")}  ${paint("Esc skips", "faint")}`,
          keep: false,
        },
        ...(live === undefined ? [] : [{ text: `${rail()}  ${live()}`, keep: false }]),
      ];
      const shown = view();
      emit(...shown);
      const timer = setInterval(() => {
        frame += 1;
        replace(shown.length, view());
      }, 100);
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
        replace(shown.length, []);
      }
    },

    progress(label) {
      let drawn = false;
      let frame = 0;
      const bar = (done: number, total: number): Row => {
        const share = total > 0 ? Math.min(1, done / total) : 0;
        const size = 20;
        const full = Math.round(share * size);
        const megabytes = (bytes: number) => Math.round(bytes / 1e6);
        frame += 1;
        return {
          text: `${rail()}${paint(spinner[frame % spinner.length] ?? "↓", "work")} ${paint(label, "ink")}  ${paint("█".repeat(full), "work")}${paint("░".repeat(size - full), "faint")}  ${paint(`${megabytes(done)} of ${megabytes(total)} MB`, "quiet")}`,
          keep: false,
        };
      };
      return {
        update(done, total) {
          replace(drawn ? 1 : 0, [bar(done, total)]);
          drawn = true;
        },
        end(text, ok = true) {
          const mark = ok ? paint("✓", "good", true) : paint("!", "bad", true);
          replace(drawn ? 1 : 0, marked(mark, text, "ink", true));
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

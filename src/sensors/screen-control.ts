import { z } from "zod";
import { errorMessage } from "../core/unknown.js";

// Varys's hands on this computer's screen, for what the user asks out loud: "scroll down",
// "switch to the browser", "click Send". An agent does several moves in one call, names what to
// press by the words on it, and reads what is on screen as a short numbered list rather than a
// picture: the way Voice Control ("Click Done", "Show numbers") and agent tools that read the
// accessibility tree work, so a move takes one call and no screenshot. Each computer's own way
// of acting (a Swift helper on a Mac, a C# helper on Windows, xdotool on Linux) sits behind
// `ScreenHands`.

/** One thing on screen a user can press, type in or pick. */
export interface ScreenElement {
  /** As the computer names it, e.g. "AXButton" or "AXTextField" on a Mac, "Edit" on Windows. */
  role: string;
  name?: string;
  /** What a field holds, or whether a box is ticked. */
  value?: string;
  focused?: boolean;
  disabled?: boolean;
}

/** The app in front, its window, and the field the cursor is in, as far as it can tell. */
export interface FrontWindow {
  app?: string;
  window?: string;
  focused?: string;
}

export interface ElementList extends FrontWindow {
  /** In screen order; element n is pressed as n + 1. */
  elements: ScreenElement[];
  /** More were there than were listed. */
  more: boolean;
}

/** Why the screen can't be used: macOS's permission is off, or this computer has no way yet. */
export class ScreenError extends Error {
  readonly code: "untrusted" | "unsupported" | "failed";
  constructor(code: ScreenError["code"], message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ScreenError";
    this.code = code;
  }
}

/** One computer's way of acting on its screen. Methods it has no way for are left out. */
export interface ScreenHands {
  front(): Promise<FrontWindow>;
  /** Lists the front window; the numbers are kept until the next list. */
  elements?(max: number): Promise<ElementList>;
  /** Presses element `index` of the last list; resolves with how, e.g. "pressed". */
  press?(index: number): Promise<string>;
  /** Scrolls by pages over element `index` of the last list, or the front window; up is y > 0. */
  scroll(pagesX: number, pagesY: number, index?: number): Promise<void>;
  /** Presses a key, e.g. "l" with ["cmd"], `times` times. */
  keys(key: string, mods: readonly Modifier[], times: number): Promise<void>;
  type(text: string): Promise<void>;
  /** Brings a running app to the front; resolves with its name, or undefined when not running. */
  activate(app: string): Promise<string | undefined>;
  /**
   * Points the list, presses and keys after it at a running app where it is, behind the window
   * in front, or back at the window in front without one. Resolves with the app's name, or
   * undefined when it isn't running.
   */
  aim?(app?: string): Promise<string | undefined>;
  /** Puts text on the clipboard, for the user to paste. */
  copy?(text: string): Promise<void>;
  /**
   * Opens a link, a file or folder, or an app that isn't running, the computer's own way;
   * `behind`, without bringing it forward where the computer can.
   */
  open(target: string, kind: "app" | "other", behind?: boolean): Promise<void>;
  /** Gets ready ahead of the first move, e.g. builds a helper; never throws. */
  prepare?(): Promise<void>;
  /** Stops what it started; may resolve once that has gone. */
  close(): void | Promise<void>;
}

const target = z.union([z.string().trim().min(1).max(200), z.number().int().min(1).max(999)]);

/** The programs that open apps and links would read a leading dash as one of their own options. */
const notAnOption = /^[^-]/;

/** One move, as an agent asks for it. Each step does exactly one thing. */
export const screenStepSchema = z
  .object({
    list: z
      .literal(true)
      .optional()
      .describe("List what can be pressed or typed in, in the front window, numbered"),
    press: target
      .optional()
      .describe(
        'Press, pick or put the cursor in something in the front window: the words on it ("Send", "Downloads") or its number from the last list',
      ),
    scroll: z.enum(["up", "down", "left", "right"]).optional().describe("Scroll the front window"),
    pages: z
      .number()
      .min(0.1)
      .max(20)
      .optional()
      .describe("With scroll: how far, in screenfuls (1 unless said)"),
    in: target.optional().describe("With scroll: the part to scroll, by its words or number"),
    keys: z
      .string()
      .trim()
      .min(1)
      .max(60)
      .optional()
      .describe(
        'Press a key or shortcut: "cmd+l", "ctrl+shift+t", "pagedown", "escape", "return", "space", "left"',
      ),
    repeat: z.number().int().min(1).max(50).optional().describe("With keys: how many times"),
    type: z.string().min(1).max(2000).optional().describe("Type text where the cursor is"),
    app: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .regex(notAnOption, "an app name can't start with a dash")
      .optional()
      .describe("Bring an app to the front by its name, opening it if it isn't running"),
    open: z
      .string()
      .trim()
      .min(1)
      .max(2000)
      .regex(notAnOption, "a link or path can't start with a dash; write a path as ./-name")
      .optional()
      .describe("Open a link, file or folder in the app that opens it"),
    copy: z.string().min(1).max(4000).optional().describe("Copy this text to the clipboard"),
    wait: z
      .number()
      .min(0)
      .max(5)
      .optional()
      .describe("Wait this many seconds, e.g. for an app to open before typing"),
  })
  .refine((step) => actionsIn(step).length === 1, {
    message:
      "each step does one thing: list, press, scroll, keys, type, app, open, copy or wait (pages, in and repeat go with one of them)",
  });

export type ScreenStep = z.infer<typeof screenStepSchema>;

const actions = ["list", "press", "scroll", "keys", "type", "app", "open", "copy", "wait"] as const;

function actionsIn(step: Partial<Record<(typeof actions)[number], unknown>>): string[] {
  return actions.filter((action) => step[action] !== undefined);
}

/** How many things a list names at most: enough for a page, few enough to read quickly. */
const listMax = 120;

/** Roles in words, e.g. "AXTextField" on a Mac and "Edit" on Windows as "text field". */
const roleWords: Record<string, string> = {
  AXButton: "button",
  AXLink: "link",
  AXTextField: "text field",
  AXTextArea: "text area",
  AXSearchField: "search field",
  AXCheckBox: "checkbox",
  AXRadioButton: "option",
  AXPopUpButton: "pop-up menu",
  AXMenuButton: "menu button",
  AXComboBox: "combo box",
  AXSlider: "slider",
  AXMenuItem: "menu item",
  AXTab: "tab",
  AXDisclosureTriangle: "disclosure",
  AXRow: "row",
  AXCell: "cell",
  AXIncrementor: "stepper",
  Edit: "text field",
  Hyperlink: "link",
  CheckBox: "checkbox",
  RadioButton: "option",
  ComboBox: "combo box",
  MenuItem: "menu item",
  TabItem: "tab",
  ListItem: "list item",
  TreeItem: "tree item",
  DataItem: "row",
  SplitButton: "split button",
  Spinner: "stepper",
};

function roleWord(role: string): string {
  return roleWords[role] ?? role.replace(/^AX/, "").toLowerCase();
}

/** `4 button "Send"`, `3 text field "To" = "anna@…" (cursor)`. */
export function elementLine(element: ScreenElement, number: number): string {
  const name = element.name === undefined ? "" : ` "${element.name}"`;
  const value = element.value === undefined ? "" : ` = "${element.value}"`;
  const notes = [element.focused === true ? "cursor" : "", element.disabled === true ? "off" : ""]
    .filter((note) => note !== "")
    .join(", ");
  return `${number} ${roleWord(element.role)}${name}${value}${notes === "" ? "" : ` (${notes})`}`;
}

/** `Safari, window "Start", cursor in "Address"`. */
export function frontLine(front: FrontWindow): string {
  if (front.app === undefined && front.window === undefined) return "Nothing is in front";
  const parts = [
    front.app ?? "An app",
    front.window === undefined || front.window === "" ? "" : `window "${front.window}"`,
    front.focused === undefined ? "" : `cursor in "${front.focused}"`,
  ];
  return parts.filter((part) => part !== "").join(", ");
}

function listText(list: ElementList): string {
  const lines = list.elements.map((element, index) => elementLine(element, index + 1));
  if (lines.length === 0) lines.push("(nothing to press or type in shows here)");
  if (list.more) lines.push("(more not listed: scroll, then list again)");
  return [`${frontLine(list)}. Numbers last until the next list:`, ...lines].join("\n");
}

function words(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * The elements a spoken name means, best first: the same words, then words that start it, then
 * words in it, as Voice Control and Voice Access match "click Send". Several equally good
 * matches are all returned, for the agent to pick between.
 */
export function matchElements(elements: readonly ScreenElement[], name: string): number[] {
  const wanted = words(name);
  if (wanted === "") return [];
  const scored = elements.map((element, index) => {
    const said = words(element.name ?? "");
    const held = words(element.value ?? "");
    let score = 0;
    if (said === wanted) score = 4;
    else if (said.startsWith(`${wanted} `) || said.endsWith(` ${wanted}`)) score = 3;
    else if (` ${said} `.includes(` ${wanted} `)) score = 2;
    else if (said.includes(wanted) || (held !== "" && held.includes(wanted))) score = 1;
    // Something switched off can't be what the user meant when something else fits.
    if (score > 0 && element.disabled === true) score -= 0.5;
    return { index, score };
  });
  const best = Math.max(0, ...scored.map((each) => each.score));
  if (best === 0) return [];
  return scored.filter((each) => each.score === best).map((each) => each.index);
}

/** A modifier key as every computer's hands name it. */
export type Modifier = "cmd" | "ctrl" | "alt" | "shift" | "super" | "fn";

/** The words for each modifier: "command", "option" and "win" are said as often as the keys. */
const modifierWords: Record<string, Modifier> = {
  cmd: "cmd",
  command: "cmd",
  ctrl: "ctrl",
  control: "ctrl",
  alt: "alt",
  option: "alt",
  opt: "alt",
  shift: "shift",
  super: "super",
  win: "super",
  windows: "super",
  meta: "super",
  fn: "fn",
};

/** "cmd+shift+t" as its key and modifiers: key "t", mods ["cmd", "shift"]. */
export function parseKeys(combo: string): { key: string; mods: Modifier[] } {
  // "cmd++" is the plus key: the last part is the key, whatever it is.
  const parts = combo.trim().split(/\s*\+\s*(?=.)/);
  const key = parts.pop() ?? "";
  const mods = parts.map((word) => {
    const mod = modifierWords[word.toLowerCase()];
    if (mod === undefined) {
      throw new ScreenError(
        "failed",
        `Unknown modifier ${word}: use cmd, ctrl, alt, shift, super or fn.`,
      );
    }
    return mod;
  });
  return { key: key === "" ? "+" : key, mods };
}

export interface ScreenControl {
  /**
   * Does the steps in order, stopping at the first that fails, and says what happened in a few
   * lines, ending with what is in front now. Runs asked for at once are done one after another.
   * `behind` names an app to do them in where it is, behind the user's window.
   */
  run(steps: readonly ScreenStep[], behind?: string): Promise<string>;
  /** Whether a run finished at or after `since`: the user saw something move. */
  movedSince(since: number): boolean;
  /** Whether keyboard or mouse input at `at` may have been Varys's own moves. */
  ownInput(at: number): boolean;
  prepare(): Promise<void>;
  /** Resolves once what it started has gone. */
  close(): Promise<void>;
}

export interface ScreenControlOptions {
  now?: () => number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** How long an app started behind the user's window may take to be ready, and how often to look. */
const startingMs = 6000;
const startingPollMs = 300;

/** Input this close to the end of a run may still be its own, e.g. a key let go late. */
const ownInputMs = 2000;

export function createScreenControl(
  hands: ScreenHands,
  options: ScreenControlOptions = {},
): ScreenControl {
  const now = options.now ?? Date.now;
  /** Whether the numbers an agent may name are from a list it has seen. */
  let listed = false;
  /** The runs asked for and not yet done; each waits for the one before. */
  let queue: Promise<unknown> = Promise.resolve();
  let pending = 0;
  /**
   * A run was asked for while another was under way: two agents may be at the screen, and
   * numbers from one's list mustn't press things in the other's.
   */
  let crowded = false;
  /** When the run now moving started, if one is. */
  let movingSince: number | undefined;
  /** When the last run ended, and when the last one that could act did. */
  let lastEnd = Number.NEGATIVE_INFINITY;
  let movedAt = Number.NEGATIVE_INFINITY;

  const list = async (): Promise<ElementList> => {
    if (hands.elements === undefined) {
      throw new ScreenError(
        "unsupported",
        "Reading what is on screen isn't available on this computer yet: use keys, app and open.",
      );
    }
    return hands.elements(listMax);
  };

  /** The number of what `which` names, from a fresh list when it is words. */
  const find = async (which: string | number): Promise<{ index: number; line: string }> => {
    if (typeof which === "number") {
      if (!listed) throw new ScreenError("failed", "There is no list yet: list first.");
      return { index: which, line: `number ${which}` };
    }
    const fresh = await list();
    listed = true;
    const found = matchElements(fresh.elements, which);
    const first = found[0];
    if (first === undefined) {
      throw new ScreenError(
        "failed",
        `Nothing named "${which}" shows in the front window. ${listText(fresh)}`,
      );
    }
    if (found.length > 1) {
      const lines = found.map((index) =>
        elementLine(fresh.elements[index] as ScreenElement, index + 1),
      );
      throw new ScreenError(
        "failed",
        `Several things match "${which}"; press one by its number:\n${lines.join("\n")}`,
      );
    }
    return {
      index: first + 1,
      line: elementLine(fresh.elements[first] as ScreenElement, first + 1).replace(/^\d+ /, ""),
    };
  };

  const step = async (each: ScreenStep, behind: boolean): Promise<string> => {
    if (each.list === true) {
      const fresh = await list();
      listed = true;
      return listText(fresh);
    }
    if (each.press !== undefined) {
      if (hands.press === undefined) {
        throw new ScreenError(
          "unsupported",
          "Pressing things by name isn't available on this computer yet: use keys instead.",
        );
      }
      const { index, line } = await find(each.press);
      const how = await hands.press(index);
      return `${how === "focused" ? "Put the cursor in" : how === "selected" ? "Picked" : "Pressed"} ${line}.`;
    }
    if (each.scroll !== undefined) {
      const pages = each.pages ?? 1;
      const where = each.in === undefined ? undefined : await find(each.in);
      const x = each.scroll === "left" ? pages : each.scroll === "right" ? -pages : 0;
      const y = each.scroll === "up" ? pages : each.scroll === "down" ? -pages : 0;
      await hands.scroll(x, y, where?.index);
      const amount = pages === 1 ? "a page" : `${pages} pages`;
      return `Scrolled ${each.scroll} ${amount}${where === undefined ? "" : ` in ${where.line}`}.`;
    }
    if (each.keys !== undefined) {
      const { key, mods } = parseKeys(each.keys);
      await hands.keys(key, mods, each.repeat ?? 1);
      // A key can change everything on screen, so old numbers may point elsewhere now.
      listed = false;
      return `Pressed ${each.keys}${(each.repeat ?? 1) > 1 ? ` ${each.repeat} times` : ""}.`;
    }
    if (each.type !== undefined) {
      await hands.type(each.type);
      return `Typed ${each.type.length} characters.`;
    }
    if (each.app !== undefined) {
      if (behind) {
        throw new ScreenError(
          "failed",
          "An app step brings an app forward: leave it out to work behind the user's window.",
        );
      }
      listed = false;
      const running = await hands.activate(each.app);
      if (running !== undefined) return `Switched to ${running}.`;
      await hands.open(each.app, "app");
      return `Opened ${each.app}.`;
    }
    if (each.open !== undefined) {
      listed = false;
      await hands.open(each.open, "other", behind);
      return `Opened ${each.open}${behind ? " behind the user's window" : ""}.`;
    }
    if (each.copy !== undefined) {
      if (hands.copy === undefined) {
        throw new ScreenError(
          "unsupported",
          "Copying isn't available on this computer yet; tell the user the text instead.",
        );
      }
      await hands.copy(each.copy);
      return `Put ${each.copy.length} characters on the clipboard.`;
    }
    if (each.wait !== undefined) {
      await sleep(each.wait * 1000);
      return `Waited ${each.wait} s.`;
    }
    throw new ScreenError("failed", "That step does nothing.");
  };

  /** Points the hands at `app` where it is, starting it behind the user's window if need be. */
  const aimAt = async (app: string): Promise<string> => {
    if (hands.aim === undefined) {
      throw new ScreenError(
        "unsupported",
        "Working behind the user's window isn't available on this computer yet: do it another way, or bring the app forward if they don't mind.",
      );
    }
    const running = await hands.aim(app);
    if (running !== undefined) return running;
    await hands.open(app, "app", true);
    for (let waited = 0; waited < startingMs; waited += startingPollMs) {
      await sleep(startingPollMs);
      const started = await hands.aim(app);
      if (started !== undefined) return started;
    }
    throw new ScreenError("failed", `${app} didn't start; try again, or do it another way.`);
  };

  /**
   * Puts back the app the user was in when the one worked in came forward anyway, as an app
   * opened behind their window may do: the last rung of Cua Driver's ladder, which restores the
   * previous app. Any other app in front is one the user switched to meanwhile, and stays.
   */
  const keepInFront = async (
    was: FrontWindow | undefined,
    worked: string | undefined,
  ): Promise<string | undefined> => {
    if (was?.app === undefined || worked === undefined || was.app === worked) return undefined;
    const now = await hands.front().catch(() => undefined);
    if (now?.app !== worked) return undefined;
    const back = await hands.activate(was.app).catch(() => undefined);
    return back === undefined ? undefined : `${now.app} came forward, so ${back} is back in front.`;
  };

  /**
   * Does the steps, adding what each did to `done`; resolves with why it stopped, if it did. The
   * first that fails stops the rest.
   */
  const doSteps = async (
    steps: readonly ScreenStep[],
    behind: boolean,
    done: string[],
  ): Promise<string | undefined> => {
    for (const [number, each] of steps.entries()) {
      try {
        done.push(await step(each, behind));
      } catch (error) {
        if (error instanceof ScreenError && error.code !== "failed") throw error;
        const stopped =
          steps.length > 1 ? ` Step ${number + 1} failed, so the rest weren't done.` : "";
        return `${errorMessage(error)}${stopped}`;
      }
    }
    return undefined;
  };

  const runSteps = async (steps: readonly ScreenStep[], behind?: string): Promise<string> => {
    const done: string[] = [];
    let was: FrontWindow | undefined;
    let worked: string | undefined;
    if (behind !== undefined) {
      was = await hands.front().catch(() => undefined);
      try {
        worked = await aimAt(behind);
      } catch (error) {
        if (error instanceof ScreenError && error.code !== "failed") throw error;
        return errorMessage(error);
      }
      done.push(`In ${worked}, behind the user's window:`);
    }
    const stopped = await doSteps(steps, behind !== undefined, done);
    if (stopped !== undefined) done.push(stopped);
    const kept = await keepInFront(was, worked);
    if (kept !== undefined) done.push(kept);
    if (stopped !== undefined) return done.join("\n");
    // A list already says what is in front.
    if (steps.at(-1)?.list === true && kept === undefined) return done.join("\n");
    const front = await hands.front().catch(() => undefined);
    return [...done, ...(front === undefined ? [] : [`Now: ${frontLine(front)}.`])].join("\n");
  };

  return {
    run(steps, behind) {
      if (pending > 0) crowded = true;
      pending += 1;
      const running = queue.then(async () => {
        // Numbers from a list of another window mean nothing in this one.
        if (crowded || behind !== undefined) listed = false;
        movingSince = now();
        try {
          const said = await runSteps(steps, behind);
          movedAt = now();
          return said;
        } finally {
          if (behind !== undefined) {
            listed = false;
            // The next run, without an app named, acts in the window in front again.
            await hands.aim?.().catch(() => {});
          }
          movingSince = undefined;
          lastEnd = now();
          pending -= 1;
          if (pending === 0 && crowded) {
            crowded = false;
            listed = false;
          }
        }
      });
      queue = running.catch(() => {});
      return running;
    },
    movedSince: (since) => movedAt >= since,
    ownInput: (at) =>
      (movingSince !== undefined && at >= movingSince) || Math.abs(at - lastEnd) < ownInputMs,
    prepare: async () => {
      await hands.prepare?.();
    },
    close: async () => {
      await hands.close();
    },
  };
}

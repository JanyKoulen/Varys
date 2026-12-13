import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openables } from "../../src/cli/view/agents.js";
import type { Frame } from "../../src/cli/view/frame.js";
import { nextDevice } from "../../src/cli/view/overlays.js";
import { renderBoot, renderView } from "../../src/cli/view/render.js";
import {
  claudeChat,
  keyAction,
  openCommand,
  resumable,
  setupCommand,
} from "../../src/cli/view/terminal.js";
import {
  type ColorLevel,
  cell,
  colorLevel,
  painter,
  type Theme,
  tail,
  width,
  withoutControls,
  wrap,
} from "../../src/cli/view/text.js";
import { ago } from "../../src/cli/view/words.js";
import type { ViewState } from "../../src/control/control-protocol.js";
import { viewNow, viewState } from "./view-fixture.js";

const frame: Frame = {
  connection: "connected",
  state: viewState,
  selected: 0,
  pane: "flow",
  ownsVarys: false,
};

function render(
  columns: number,
  rows: number,
  changes: Partial<Frame> = {},
  level: ColorLevel = "none",
  theme: Theme = "neon",
) {
  return renderView(
    { ...frame, ...changes },
    { columns, rows, now: viewNow, level, theme, home: "/Users/alex", tick: 0 },
  );
}

/** The row that holds `text`, squeezed to single spaces. */
const row = (lines: string[], text: string) =>
  lines
    .find((line) => line.includes(text))
    ?.replace(/\s+/g, " ")
    .trim();

describe("terminal view", () => {
  it("draws the wide layout at 120 columns", () => {
    expect(`\n${render(120, 40).join("\n")}\n`).toMatchSnapshot();
  });

  it("draws the narrow layout at 80 columns", () => {
    expect(`\n${render(80, 24).join("\n")}\n`).toMatchSnapshot();
  });

  it("fills the terminal exactly, every line its full width, at any size and in any theme", () => {
    for (const [columns, rows] of [
      [80, 24],
      [120, 40],
      [100, 30],
      [60, 16],
      [40, 12],
      [200, 60],
      [20, 6],
    ] as const) {
      for (const level of ["none", "basic", "256", "true"] as const) {
        for (const pane of ["flow", "log"] as const) {
          const lines = render(columns, rows, { pane }, level);
          expect(lines).toHaveLength(rows);
          for (const line of lines) expect(width(line)).toBe(columns);
        }
      }
    }
  });

  it("puts the session that needs the user first, and says so on the NOW line", () => {
    const lines = render(120, 40);
    expect(row(lines, "NOW")).toContain("backend needs you");
    const agents = lines.filter((line) => /│ +. ◆ varys|│ +. [○●⠋-⣿] /.test(line));
    expect(agents[0]).toContain("varys");
    expect(row(lines, "~/code/api")).toContain("backend needs you");
  });

  it("shows step by step what Varys sends where and what comes back", () => {
    const text = render(120, 40).join("\n");
    expect(text).toMatch(/you +─▶ varys +tell the game the jump feels floaty/);
    expect(text).toMatch(/varys +─▶ game +“the jump feels floaty” +✓ sent/);
    expect(text).toMatch(/varys +─▶ claude +started: play something calm/);
    expect(text).toMatch(/varys +\?▶ you +Push the fix to main\?/);
    expect(text).toMatch(/varys +─◉ says +Sent to the game\./);
    expect(text).toMatch(/game +─▶ varys +Got it, lowering the jump gravity/);
    // A session still at work keeps a moving line at the bottom.
    expect(text).toMatch(/game +\S +working · adding the pause menu/);
  });

  it("shows devices grouped by place, with what is off", () => {
    const text = render(120, 40).join("\n");
    expect(text).toContain("DEVICES");
    expect(text).toMatch(/◆ desk/);
    expect(text).toMatch(/◇ kitchen/);
    expect(text).toMatch(/mic +○ iPad \(off\)/);
    expect(text).toContain("EYE · iPhone");
  });

  it("shows what the microphone hears next to its level", () => {
    const state = { ...viewState, hears: ["speech", "doorbell", "music"] };
    const header = render(120, 40, { state })[0] ?? "";
    expect(header).toContain("♪ speech · doorbell");
    expect(header).not.toContain("music");
    expect(render(120, 40)[0]).not.toContain("♪");
  });

  it("says it heard the user and stayed quiet only while nothing else is going on", () => {
    const quiet = {
      ...viewState,
      sessions: [],
      conversation: [],
      voice: "ready" as const,
      stayedQuiet: { at: viewNow - 3000, why: "it didn't sound like a question or a request" },
    };
    expect(row(render(120, 40, { state: quiet }), "NOW")).toBe(
      "NOW ▸ heard you, stayed quiet: it didn't sound like a question or a request · say “Hey Varys” to talk to it",
    );
    expect(row(render(120, 40, { state: { ...quiet, voice: "working" } }), "NOW")).toMatch(
      /^NOW ▸ working/,
    );
    const later = { ...quiet, stayedQuiet: { ...quiet.stayedQuiet, at: viewNow - 9000 } };
    expect(row(render(120, 40, { state: later }), "NOW")).toBe("NOW ▸ ready · say “Hey Varys”");
  });

  it("marks the picked agent, and moves the mark", () => {
    expect(row(render(120, 40, { selected: 0 }), "│ ▸")).toContain("varys");
    expect(row(render(120, 40, { selected: 1 }), "│ ▸")).toContain("play something calm");
    expect(row(render(120, 40, { selected: 3 }), "│ ▸")).toContain("backend");
  });

  it("puts the tasks Varys started under its own row", () => {
    const rows = openables(viewState).map((each) =>
      each.kind === "varys" ? "varys" : each.kind === "task" ? each.task.title : each.session.name,
    );
    expect(rows).toEqual([
      "varys",
      "play something calm",
      "check the PR on my site",
      "backend",
      "game",
      "frontend",
      "varys",
    ]);
  });

  /** A busy day: ten quiet chats, five that ended and six requests Varys finished. */
  const busy: ViewState = {
    ...viewState,
    sessions: [
      ...viewState.sessions,
      ...Array.from({ length: 10 }, (_, index) => ({
        id: `quiet${index}`,
        name: `Claude, question ${index}`,
        folder: "/Users/alex/Varys General",
        state: "idle" as const,
        note: `answered question ${index}`,
        lastActive: viewNow - (20 + index * 9) * 60_000,
      })),
      ...Array.from({ length: 5 }, (_, index) => ({
        id: `old${index}`,
        name: `old ${index}`,
        folder: "/Users/alex/code/old",
        state: "ended" as const,
        lastActive: viewNow - (60 + index * 20) * 60_000,
      })),
    ],
    tasks: [
      ...viewState.tasks,
      ...Array.from({ length: 6 }, (_, index) => ({
        title: `request ${index}`,
        folder: "/Users/alex/Varys General",
        state: "done" as const,
        since: viewNow - (50 + index * 10) * 60_000,
        at: viewNow - (50 + index * 10) * 60_000,
      })),
    ],
  };

  it("keeps room for the flow on a busy day, and folds what is quiet, done or ended", () => {
    const lines = render(80, 24, { state: busy });
    const text = lines.join("\n");
    // What needs the user or works stays in view.
    for (const name of ["◆ varys", "play something calm", "backend", "game"]) {
      expect(text).toContain(name);
    }
    expect(row(lines, "+ ")).toBe("│ + 18 more: 5 quiet, 7 done, 6 ended ↑↓ shows them │");
    expect(text).not.toContain("old 0");
    // The flow keeps at least 40% of the screen under the NOW line.
    const flowTop = lines.findIndex((line) => line.includes("FLOW"));
    expect(lines.length - 1 - flowTop).toBeGreaterThanOrEqual(8);
    expect(text).toMatch(/game +─▶ varys +Got it, lowering the jump gravity/);
  });

  it("shows a folded row once it is picked", () => {
    const at = openables(busy).findIndex(
      (each) => each.kind === "session" && each.session.name === "old 3",
    );
    const lines = render(80, 24, { state: busy, selected: at });
    expect(row(lines, "│ ▸")).toContain("old 3");
    expect(row(lines, "+ ")).toContain("more");
  });

  it("uses true colour, 256 or basic colours as the terminal allows, and none with NO_COLOR", () => {
    expect(render(120, 40, {}, "true").join("\n")).toContain("38;2;");
    const ansi256 = render(120, 40, {}, "256").join("\n");
    expect(ansi256).toContain("38;5;");
    expect(ansi256).not.toContain("38;2;");
    const basic = render(120, 40, {}, "basic").join("\n");
    expect(basic).not.toContain("38;5;");
    expect(basic).not.toContain("38;2;");
    expect(basic).toContain("\x1b[");
    expect(render(120, 40, {}, "none").join("\n")).not.toContain("\x1b");
    expect(render(120, 40, {}, "true", "amber").join("\n")).not.toBe(
      render(120, 40, {}, "true", "neon").join("\n"),
    );
    expect(colorLevel(24, {})).toBe("true");
    expect(colorLevel(8, {})).toBe("256");
    expect(colorLevel(4, {})).toBe("basic");
    expect(colorLevel(24, { NO_COLOR: "1" })).toBe("none");
    expect(colorLevel(1, {})).toBe("none");
  });

  it("shows the log instead of the flow", () => {
    const text = render(80, 30, { pane: "log" }).join("\n");
    expect(text).toContain("heard Hey Varys on desk");
    expect(text).not.toContain("─◉ says");
    expect(text).toContain("LOG");
  });

  it("draws the log in a narrow window, even with a line it can't break", () => {
    // At 15 columns the log's text gets one column, narrower than 日.
    const state = { ...viewState, log: [{ at: "2026-10-23T18:29:00", text: "heard 日本語 👋" }] };
    const lines = render(15, 20, { pane: "log", state });
    expect(lines.length).toBeGreaterThan(0);
  });

  it("offers to start Varys when it isn't running, with what it said if it stopped", () => {
    const text = render(80, 24, {
      connection: "not running",
      startLog: ["Starting Varys…", "Error: port 8443 is in use"],
    }).join("\n");
    expect(text).toContain("Varys isn't running.");
    expect(text).toContain("port 8443 is in use");
    expect(text).toContain("↵ start Varys · ? all keys · esc quit");
  });

  it("names its keys in words at any width, and ? lists them all", () => {
    const foot = (columns: number) => render(columns, 24).at(-1)?.trim();
    expect(foot(120)).toBe(
      "↑↓ pick · ↵ open · d devices · p pair a phone · tab log · ? all keys · esc quit",
    );
    expect(foot(80)).toBe("↑↓ pick · ↵ open · d devices · ? all keys · esc quit");
    expect(foot(40)).toBe("↵ open · ? all keys · esc quit");
    const help = render(80, 24, { help: true });
    const text = help.join("\n");
    expect(text).toContain("KEYS");
    for (const words of [
      "pick a row in AGENTS",
      "make a new routine, with Claude",
      "switch to the next camera",
      "press twice to quit this view; Varys keeps running",
      "say “Hey Varys”",
    ]) {
      expect(text).toContain(words);
    }
    expect(help.at(-1)?.trim()).toBe("any key closes this");
    expect(render(80, 24, { help: true, ownsVarys: true }).join("\n")).toContain(
      "press twice to quit and stop Varys: this view started it",
    );
    // Even before Varys answers.
    expect(render(80, 24, { connection: "not running", help: true }).join("\n")).toContain(
      "pick a row in AGENTS",
    );
  });

  it("says the place speaks elsewhere while its own speaker plays something", () => {
    const [desk, ...others] = viewState.places;
    if (desk === undefined) throw new Error("the fixture has a desk");
    const state: ViewState = {
      ...viewState,
      places: [{ ...desk, playing: "Hall speaker" }, ...others],
    };
    expect(render(120, 40, { state }).join("\n")).toMatch(
      /out +● MacBook *│\n.*│ +Hall speaker is playing/,
    );
  });

  it("points to o for the console when no camera is on here, never the link itself", () => {
    const [desk, ...others] = viewState.places;
    if (desk === undefined) throw new Error("the fixture has a desk");
    const state: ViewState = {
      ...viewState,
      places: [
        { ...desk, devices: { ...desk.devices, camera: { name: "iPhone", on: false } } },
        ...others,
      ],
    };
    const text = render(120, 40, { state }).join("\n");
    expect(text).toContain("o open the console for a camera");
    // Copied over the box's lines, a link would carry them along.
    expect(text).not.toContain("192.168.1.20:8443");
    expect(render(80, 24, { help: true }).join("\n")).toContain("open the console in the browser");
  });

  it("says quitting stops Varys when this view started it", () => {
    expect(render(120, 24, { ownsVarys: true }).join("\n")).toContain("esc stop Varys and quit");
  });

  it("shows a phone pairing code over the view, whole even on a short terminal", () => {
    const size = 25;
    const modules = Array.from({ length: size }, (_, y) =>
      Array.from({ length: size }, (_, x) => (x + y) % 3 === 0),
    );
    const pairing = {
      link: "https://192.168.1.20:8443/#pair=abc",
      expiresAt: viewNow + 5 * 60_000,
      modules,
    };
    const tall = render(120, 40, { pairing }).join("\n");
    expect(tall).toContain("PAIR A PHONE");
    expect(tall).toContain("https://192.168.1.20:8443/#pair=abc");
    expect(tall).toContain("5 more minutes");
    expect(tall).toContain("p or esc close");
    const short = render(80, 24, { pairing });
    expect(short).toHaveLength(24);
    // Two rows of modules per line, plus the quiet zone.
    expect(short.filter((line) => /[█▀▄]{20}/.test(line)).length).toBeGreaterThanOrEqual(13);
  });

  it("draws the start-up logo, growing as it loads", () => {
    const options = { columns: 80, rows: 20, now: viewNow, level: "none", theme: "neon" } as const;
    const done = renderBoot(1, options);
    expect(done).toHaveLength(20);
    for (const line of done) expect(width(line)).toBe(80);
    expect(done.join("\n")).toContain("██╗   ██╗");
    expect(renderBoot(0, options).join("").trim()).toBe("");
  });
});

describe("terminal view text", () => {
  it("counts wide characters and colour codes right", () => {
    expect(width("game")).toBe(4);
    expect(width("\x1b[1mgame\x1b[0m")).toBe(4);
    expect(width("\x1b[38;2;1;2;3mgame\x1b[0m")).toBe(4);
    expect(width("日本")).toBe(4);
    expect(width("🎵 calm")).toBe(7);
    expect(cell("play something calm", 10)).toBe("play some…");
    expect(cell("2m", 4, "right")).toBe("  2m");
    expect(tail("hello world", 6)).toBe("…world");
    expect(painter("none")("x", "brand")).toBe("x");
  });

  it("takes the terminal codes out of text from outside, keeping tabs and new lines", () => {
    expect(withoutControls("a\u001b[2Jb\u001b]0;title\u0007c\u009bd\re\tf\ng")).toBe("abcde\tf\ng");
    expect(
      withoutControls({ notes: ["x\u0007"], at: 3, nested: { text: "\u001b[31mred" } }),
    ).toEqual({ notes: ["x"], at: 3, nested: { text: "red" } });
  });

  it("wraps at spaces and breaks words longer than a line", () => {
    expect(wrap("lowering the jump gravity and trying again", 16)).toEqual([
      "lowering the",
      "jump gravity and",
      "trying again",
    ]);
    expect(wrap("see https://example.com/a/very/long/path", 12)).toEqual([
      "see",
      "https://exam",
      "ple.com/a/ve",
      "ry/long/path",
    ]);
    // A character two columns wide on a line one column wide still gets a line of its own.
    expect(wrap("日本語", 1)).toEqual(["日", "本", "語"]);
  });

  it("says how long ago, in the fewest characters", () => {
    expect(ago(viewNow, viewNow - 10_000)).toBe("now");
    expect(ago(viewNow, viewNow - 12 * 60_000)).toBe("12m");
    expect(ago(viewNow, viewNow - 3 * 3_600_000)).toBe("3h");
  });
});

describe("terminal view keys", () => {
  it("has no typing: letters are commands, and the rest does nothing", () => {
    expect(keyAction({ name: "up" }, "connected", false)).toEqual({ type: "move", by: -1 });
    expect(keyAction({ name: "j" }, "connected", false)).toEqual({ type: "move", by: 1 });
    expect(keyAction({ name: "return" }, "connected", false)).toEqual({ type: "open" });
    expect(keyAction({ name: "n" }, "connected", false)).toEqual({ type: "routine" });
    expect(keyAction({ name: "e" }, "connected", false)).toEqual({ type: "behaviour" });
    expect(keyAction({ name: "c" }, "connected", false)).toEqual({ type: "camera" });
    expect(keyAction({ name: "w" }, "connected", false)).toEqual({ type: "webcam" });
    expect(keyAction({ name: "o" }, "connected", false)).toEqual({ type: "console" });
    expect(keyAction({ name: "p" }, "connected", false)).toEqual({ type: "pair" });
    expect(keyAction({ name: "t" }, "connected", false)).toEqual({ type: "theme" });
    expect(keyAction({ name: "tab" }, "connected", false)).toEqual({ type: "toggle" });
    expect(keyAction({ name: "g" }, "connected", false)).toEqual({ type: "none" });
    expect(keyAction({}, "connected", false)).toEqual({ type: "none" });
  });

  it("quits with Ctrl+C, asks first on escape or q, and closes the pairing code first", () => {
    expect(keyAction({ name: "escape" }, "connected", false)).toEqual({ type: "askQuit" });
    expect(keyAction({ name: "q" }, "connected", false)).toEqual({ type: "askQuit" });
    expect(keyAction({ name: "q" }, "not running", false)).toEqual({ type: "askQuit" });
    // Esc once, and twice in quick succession, as readline reports them.
    expect(keyAction({ name: "escape", meta: true, sequence: "\x1b" }, "connected", false)).toEqual(
      { type: "askQuit" },
    );
    expect(
      keyAction({ name: "escape", meta: true, sequence: "\x1b\x1b" }, "connected", false),
    ).toEqual({ type: "quit" });
    expect(keyAction({ name: "c", ctrl: true }, "connected", false)).toEqual({ type: "quit" });
    expect(keyAction({ name: "d", ctrl: true }, "connected", false)).toEqual({ type: "quit" });
    expect(keyAction({ name: "escape" }, "connected", true)).toEqual({ type: "unpair" });
    expect(keyAction({ name: "p" }, "connected", true)).toEqual({ type: "unpair" });
    expect(keyAction({ name: "n" }, "connected", true)).toEqual({ type: "none" });
    expect(keyAction({ name: "d" }, "connected", false)).toEqual({ type: "devices" });
    // In the devices panel, arrows pick the role and the device.
    expect(keyAction({ name: "down" }, "connected", false, true)).toEqual({
      type: "deviceRole",
      by: 1,
    });
    expect(keyAction({ name: "left" }, "connected", false, true)).toEqual({
      type: "deviceCycle",
      by: -1,
    });
    expect(keyAction({ name: "right" }, "connected", false, true)).toEqual({
      type: "deviceCycle",
      by: 1,
    });
    expect(keyAction({ name: "escape" }, "connected", false, true)).toEqual({
      type: "closeDevices",
    });
    expect(keyAction({ name: "d" }, "connected", false, true)).toEqual({ type: "closeDevices" });
    expect(keyAction({ name: "n" }, "connected", false, true)).toEqual({ type: "none" });
  });

  it("opens the keys panel with ?, and any key closes it", () => {
    expect(keyAction({ sequence: "?" }, "connected", false)).toEqual({ type: "help" });
    expect(keyAction({ sequence: "?" }, "not running", false)).toEqual({ type: "help" });
    expect(keyAction({ name: "n" }, "connected", false, false, true)).toEqual({
      type: "closeHelp",
    });
    expect(keyAction({ name: "escape" }, "connected", false, false, true)).toEqual({
      type: "closeHelp",
    });
    expect(keyAction({ name: "c", ctrl: true }, "connected", false, false, true)).toEqual({
      type: "quit",
    });
  });

  it("starts Varys from the not-running screen", () => {
    expect(keyAction({ name: "return" }, "not running", false)).toEqual({ type: "start" });
    expect(keyAction({ name: "s" }, "not running", false)).toEqual({ type: "start" });
    expect(keyAction({ name: "n" }, "not running", false)).toEqual({ type: "none" });
    expect(keyAction({ name: "return" }, "connecting", false)).toEqual({ type: "none" });
  });
});

describe("opening from the view", () => {
  const paths = {
    home: "/Users/alex/.varys",
    routines: "/Users/alex/.varys/routines",
    agent: "/Users/alex/.varys/agent",
  };

  it("knows which Claude chat a command reopens, to open it in the Claude app", () => {
    expect(claudeChat({ folder: "/p", command: "claude --resume 'abc'" })).toEqual({
      sessionId: "abc",
    });
    expect(claudeChat({ folder: "/p", command: "claude --resume 'it'\\''s'" })).toEqual({
      sessionId: "it's",
    });
    expect(claudeChat({ folder: "/p", command: "claude --continue" })).toEqual({
      sessionId: undefined,
    });
    // The list of sessions, a new chat or another agent stays in a terminal.
    expect(claudeChat({ folder: "/p", command: "claude --resume" })).toBeUndefined();
    expect(claudeChat({ folder: "/p", command: "codex resume 'abc'" })).toBeUndefined();
    expect(claudeChat({ folder: "/p", command: "claude 'make a routine'" })).toBeUndefined();
  });

  it("reopens a session where it left off, and Varys's own conversation", () => {
    const rows = openables(viewState);
    expect(rows[0]).toEqual({ kind: "varys" });
    expect(openCommand(rows[0] ?? { kind: "varys" }, paths)).toEqual({
      folder: "/Users/alex/.varys/agent",
      command: "claude --continue",
    });
    const backend = rows.find((each) => each.kind === "session" && each.session.name === "backend");
    expect(backend && openCommand(backend, paths)).toEqual({
      folder: "/Users/alex/code/api",
      command: "claude --resume 'sess-backend'",
    });
    expect(
      openCommand(
        {
          kind: "session",
          session: {
            id: "c",
            name: "x",
            folder: "/w",
            harness: "codex",
            sessionId: "it's",
            lastActive: 0,
          },
        },
        paths,
      ),
    ).toEqual({ folder: "/w", command: "codex resume 'it'\\''s'" });
    expect(
      openCommand({ kind: "session", session: { id: "c", name: "x", lastActive: 0 } }, paths),
    ).toBe(undefined);
  });

  it("opens a task Varys started in the folder it ran in", () => {
    const tasks = openables(viewState).filter((each) => each.kind === "task");
    expect(tasks.map((each) => openCommand(each, paths))).toEqual([
      // Its session isn't known yet: the latest one in its folder.
      { folder: "/Users/alex/Varys General", command: "claude --continue" },
      { folder: "/Users/alex/code/personal-website", command: "claude --resume 's-site'" },
    ]);
  });

  it("opens Claude Code told how routines and Varys's behaviour are kept", () => {
    const routine = setupCommand("routine", paths);
    if (routine === undefined) throw new Error("no command");
    // In the general folder, so the session is listed with Varys's others.
    expect(routine.folder).toBe("/Users/alex/.varys/agent");
    expect(routine.command).toMatch(
      /^claude --append-system-prompt '.*' 'I'\\''d like to make a new routine\.'$/,
    );
    expect(routine.command).toContain("/Users/alex/.varys/routines");
    expect(routine.command).toContain("routine-format.md");
    expect(setupCommand("behaviour", paths)?.command).toContain(
      "/Users/alex/.varys/agent/AGENTS.md",
    );
  });

  it("opens Codex instead when it is the user's agent", () => {
    const routine = setupCommand("routine", paths, "codex");
    if (routine === undefined) throw new Error("no command");
    expect(routine.folder).toBe("/Users/alex/.varys/agent");
    expect(routine.command).toMatch(/^codex '.*I'\\''d like to make a new routine\.'$/s);
    expect(routine.command).toContain("routine-format.md");
  });

  it("opens nothing for an agent Varys doesn't know", () => {
    expect(setupCommand("routine", paths, "hermes")).toBeUndefined();
  });
});

describe("devices panel", () => {
  const place = {
    id: "desk",
    name: "desk",
    chosen: { camera: "mac", speaker: "iPad" },
    using: {
      microphone: { id: "phone", name: "Sam's iPhone" },
      camera: { id: "computer", name: "Mac" },
      speaker: { id: "computer", name: "Mac" },
    },
    options: {
      microphone: [
        { id: "computer", name: "Mac" },
        { id: "phone", name: "Sam's iPhone" },
      ],
      camera: [
        { id: "computer", name: "Mac" },
        { id: "phone", name: "Sam's iPhone" },
      ],
      speaker: [{ id: "computer", name: "Mac" }],
    },
  };

  it("shows each role's device, auto, and a chosen device that is off", () => {
    const text = render(100, 30, { devices: { role: 1, place } }).join("\n");
    expect(text).toContain("DEVICES · desk");
    expect(text).toMatch(/mic +auto +Sam's iPhone/);
    expect(text).toMatch(/▸ camera +◂ Mac ▸/);
    expect(text).toMatch(/speaker +iPad +off, using Mac/);
    expect(text).toContain("←→ device");
  });

  it("shows a chosen speaker that plays something as playing, not off", () => {
    const playing = {
      ...place,
      options: {
        ...place.options,
        speaker: [...place.options.speaker, { id: "ipad", name: "iPad" }],
      },
      playing: { id: "ipad", name: "iPad" },
    };
    const text = render(100, 30, { devices: { role: 1, place: playing } }).join("\n");
    expect(text).toMatch(/speaker +iPad +playing, using Mac/);
    expect(text).not.toContain("off, using");
  });

  it("moves through auto and each device that is on", () => {
    expect(nextDevice(place, "microphone", 1)).toEqual({ id: "computer", name: "Mac" });
    expect(nextDevice(place, "camera", 1)).toEqual({ id: "phone", name: "Sam's iPhone" });
    expect(nextDevice(place, "camera", -1)).toBeUndefined();
    expect(nextDevice(place, "microphone", -1)).toEqual({ id: "phone", name: "Sam's iPhone" });
  });
});

describe("resuming a session", () => {
  it("opens it in the folder Claude Code saved it from, or the list if it wasn't saved", async () => {
    const projects = await mkdtemp(join(tmpdir(), "varys-claude-"));
    try {
      await mkdir(join(projects, "-Users-alex-Varys-General"));
      await writeFile(
        join(projects, "-Users-alex-Varys-General", "s1.jsonl"),
        `${JSON.stringify({ type: "user", cwd: "/Users/alex/Varys General" })}\n`,
      );
      expect(
        await resumable({ folder: "/somewhere", command: "claude --resume 's1'" }, projects),
      ).toEqual({
        launch: { folder: "/Users/alex/Varys General", command: "claude --resume 's1'" },
      });
      expect(
        await resumable(
          { folder: "/Users/alex/site", command: "claude --resume 'gone'" },
          projects,
        ),
      ).toEqual({
        launch: { folder: "/Users/alex/site", command: "claude --resume" },
        note: "that session wasn't saved; pick one from the list",
      });
      const other = { folder: "/w", command: "codex resume 'x'" };
      expect(await resumable(other, projects)).toEqual({ launch: other });
    } finally {
      await rm(projects, { recursive: true, force: true });
    }
  });
});

describe("glance at an agent", () => {
  const withSteps = {
    ...viewState,
    sessions: viewState.sessions.map((session) =>
      session.id === "s1"
        ? { ...session, steps: ["make a pause menu", "Read src/menu.ts", "Edit src/menu.ts"] }
        : session.id === "s3"
          ? { ...session, doneAt: viewNow - 3000 }
          : session,
    ),
  };

  it("shows what the picked agent did before, under its row", () => {
    const picked = openables(withSteps).findIndex(
      (item) => item.kind === "session" && item.session.id === "s1",
    );
    const lines = render(120, 40, { state: withSteps, selected: picked });
    const at = lines.findIndex((line) => line.includes("adding the pause menu"));
    expect(lines[at + 1]).toContain("│ make a pause menu");
    expect(lines[at + 3]).toContain("└ Edit src/menu.ts");
    // Not picked: no card.
    const other = render(120, 40, { state: withSteps, selected: 0 });
    expect(other.some((line) => line.includes("make a pause menu"))).toBe(false);
  });

  it("says done for a moment after an agent finishes", () => {
    expect(row(render(120, 40, { state: withSteps }), "frontend")).toContain("✓ done");
    const later = {
      ...withSteps,
      sessions: withSteps.sessions.map((s) => ({ ...s, doneAt: viewNow - 60_000 })),
    };
    expect(row(render(120, 40, { state: later }), "frontend")).toContain("all good");
  });
});

describe("the day's tape", () => {
  const hour = 3_600_000;
  const today = [
    { at: viewNow - 9 * hour, kind: "seen" as const },
    { at: viewNow - 4 * hour, kind: "done" as const },
    { at: viewNow - 4 * hour + 1000, kind: "heard" as const },
    { at: viewNow - 10 * 60_000, kind: "said" as const },
  ];

  it("shows the day so far, with hour labels, when there is room", () => {
    const lines = render(120, 44, { state: { ...viewState, today } });
    const title = lines.findIndex((line) => line.includes("TODAY"));
    expect(title).toBeGreaterThan(0);
    expect(row(lines, "TODAY")).toContain(
      "TODAY · since 09:30 ● heard 1 ● said 1 ● seen 1 ● agent done 1",
    );
    expect((lines[title + 1]?.match(/●/g) ?? []).length).toBe(3);
    expect(lines[title + 2]).toMatch(/09:00 .*11:00 .* now/);
    expect(lines.some((line) => line.includes("FLOW"))).toBe(true);
  });

  it("spreads a few minutes over the whole line, with minute labels", () => {
    const minute = 60_000;
    const lately = [
      { at: viewNow - 5 * minute + 15_000, kind: "done" as const },
      { at: viewNow - 3 * minute, kind: "heard" as const },
      { at: viewNow - minute, kind: "said" as const },
    ];
    const lines = render(120, 44, { state: { ...viewState, today: lately } });
    const title = lines.findIndex((line) => line.includes("TODAY"));
    expect(lines[title]).toContain("since 18:25");
    const tape = lines[title + 1] ?? "";
    // Not bunched at the end: the first dot sits in the first tenth of the line.
    expect(tape.indexOf("●")).toBeLessThan(tape.length / 10);
    expect(lines[title + 2]).toMatch(/18:25 .*18:27 .* now/);
  });

  it("stays out of a short terminal, and of a day with nothing yet", () => {
    expect(render(120, 24, { state: { ...viewState, today } }).join("\n")).not.toContain("TODAY");
    expect(render(120, 44).join("\n")).not.toContain("TODAY");
  });
});

describe("how long Varys takes to answer", () => {
  it("shows on Varys's first reply how long after your words it came", () => {
    expect(row(render(120, 40), "✓ sent")).toContain("✓ sent · in 1.0s");
    // Only the first reply to what you said: the rest of the turn has no time.
    expect(row(render(120, 40), "Sent to the game.")).not.toContain(" in ");
  });

  it("marks a slow answer in the working colour", () => {
    const slow: ViewState = {
      ...viewState,
      conversation: [
        { at: viewNow - 20_000, who: "you", text: "what's on today" },
        { at: viewNow - 4_500, who: "varys", text: "Two meetings." },
      ],
    };
    const lines = render(120, 40, { state: slow }, "basic");
    const line = lines.find((text) => text.includes("─◉")) ?? "";
    expect(line).toContain("\x1b[33m  · in 16s");
  });

  it("counts up while Varys works on what you said, on the flow and the NOW line", () => {
    const working: ViewState = {
      ...viewState,
      voice: "working",
      sessions: [],
      conversation: [{ at: viewNow - 7_400, who: "you", text: "what's on today" }],
    };
    const lines = render(120, 40, { state: working });
    expect(row(lines, "working on it")).toMatch(/varys \S working on it · 7\.4s/);
    expect(row(lines, "NOW")).toMatch(/NOW ▸ working \S 7\.4s/);
    // Once Varys answers, the count stops.
    const answered = {
      ...working,
      conversation: [
        ...working.conversation,
        { at: viewNow - 1_000, who: "varys" as const, text: "Two meetings." },
      ],
    };
    expect(render(120, 40, { state: answered }).some((l) => l.includes("working on it"))).toBe(
      false,
    );
  });
});

describe("the flow of one agent", () => {
  const pick = (id: string) =>
    openables(viewState).findIndex((item) => item.kind === "session" && item.session.id === id);

  it("shows only what went to and came from the picked agent, with what you said to it", () => {
    const lines = render(120, 40, { selected: pick("s1") });
    const text = lines.join("\n");
    expect(row(lines, "FLOW")).toContain("FLOW · only game · pick varys for everything");
    expect(text).toMatch(/you +─▶ varys +tell the game the jump feels floaty/);
    expect(text).toMatch(/varys +─▶ game +“the jump feels floaty”/);
    expect(text).toMatch(/game +─▶ varys +Got it, lowering the jump gravity/);
    expect(text).toMatch(/game +\S +working · adding the pause menu/);
    // Not about the game: left out.
    expect(text).not.toContain("started: play something calm");
    expect(text).not.toContain("Push the fix to main?");
  });

  it("says when nothing has gone to the picked agent yet", () => {
    const lines = render(120, 40, { selected: pick("s3") });
    expect(row(lines, "Nothing between")).toContain(
      "Nothing between Varys and frontend yet. Pick varys to see everything.",
    );
  });

  it("shows everything with Varys's own row picked, and in the log", () => {
    expect(row(render(120, 40), "FLOW")).toContain("you ─▶ varys ─▶ agents ─▶ back");
    expect(row(render(120, 40, { selected: pick("s1"), pane: "log" }), "LOG")).toContain(
      "LOG · tab for the flow",
    );
  });
});

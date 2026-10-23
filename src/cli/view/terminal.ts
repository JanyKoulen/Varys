import type { ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import { emitKeypressEvents } from "node:readline";
import { type ControlClient, NotRunningError } from "../control-client.js";
import type { ViewState } from "../control-protocol.js";
import { type Connection, type Frame, renderView } from "./render.js";
import { colorLevel, painter } from "./text.js";

/** A key as Node's readline reports it. */
export interface Key {
  name?: string;
  ctrl?: boolean;
  meta?: boolean;
  sequence?: string;
}

export type KeyAction =
  | { type: "input"; input: string }
  | { type: "send"; text: string }
  | { type: "toggle" }
  | { type: "start" }
  | { type: "quit" }
  | { type: "none" };

/** What a key press does, given what is typed and whether Varys is there. */
export function keyAction(
  key: Key,
  text: string | undefined,
  input: string,
  connection: Connection,
): KeyAction {
  if (key.ctrl === true && (key.name === "c" || key.name === "d")) return { type: "quit" };
  if (key.name === "escape") return input === "" ? { type: "quit" } : { type: "input", input: "" };
  if (connection === "not running") {
    if (key.name === "return" || key.name === "enter" || key.name === "s") return { type: "start" };
    if (key.name === "q") return { type: "quit" };
    return { type: "none" };
  }
  if (connection !== "connected") {
    return key.name === "q" ? { type: "quit" } : { type: "none" };
  }
  if (key.name === "return" || key.name === "enter") {
    const words = input.trim();
    return words === "" ? { type: "none" } : { type: "send", text: words };
  }
  if (key.name === "tab") return { type: "toggle" };
  if (key.name === "backspace") return { type: "input", input: [...input].slice(0, -1).join("") };
  if (key.ctrl === true && key.name === "u") return { type: "input", input: "" };
  if (key.ctrl === true && key.name === "w") {
    return { type: "input", input: input.replace(/\S+\s*$/, "") };
  }
  if (key.ctrl === true || key.meta === true || text === undefined) return { type: "none" };
  // Printable text, typed or pasted; line breaks in a paste become spaces.
  const printable = [...text.replace(/[\r\n\t]+/g, " ")]
    .filter((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code >= 0x20 && code !== 0x7f;
    })
    .join("");
  return printable === "" ? { type: "none" } : { type: "input", input: input + printable };
}

export interface ViewOptions {
  client: ControlClient;
  stdin: NodeJS.ReadStream;
  stdout: NodeJS.WriteStream;
  env: NodeJS.ProcessEnv;
  /** Starts Varys in the background, for when it isn't running yet. */
  startVarys: () => ChildProcess;
}

const retryMs = 1000;
const noticeMs = 2500;
const maxStartLog = 200;
const stopWaitMs = 15_000;

/**
 * The live view `varys` opens in a terminal: what is running, where, and what was said, with
 * a line to type instead of talking. Resolves with the exit code once the user quits.
 */
export async function runView(options: ViewOptions): Promise<number> {
  const { client, stdin, stdout } = options;
  const paint = painter(colorLevel(stdout.getColorDepth?.() ?? 1, options.env));
  const frame: Frame = {
    connection: "connecting",
    input: "",
    pane: "conversation",
    ownsVarys: false,
  };
  const startLog: string[] = [];
  let child: ChildProcess | undefined;
  let noticeTimer: NodeJS.Timeout | undefined;
  let drawing: NodeJS.Timeout | undefined;
  let quitting = false;
  const stopWatching = new AbortController();

  const draw = () => {
    drawing = undefined;
    const lines = renderView(
      { ...frame, ...(startLog.length === 0 ? {} : { startLog }) },
      {
        columns: stdout.columns ?? 80,
        rows: stdout.rows ?? 24,
        now: Date.now(),
        paint,
        home: homedir(),
      },
    );
    // Drawn in one write, inside a synchronized update where the terminal supports it.
    stdout.write(
      `\x1b[?2026h\x1b[H${lines.map((line) => `${line}\x1b[K`).join("\r\n")}\x1b[J\x1b[?2026l`,
    );
  };
  const redraw = () => {
    drawing ??= setTimeout(draw, 16);
  };

  const notice = (text: string) => {
    frame.notice = text;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      delete frame.notice;
      redraw();
    }, noticeMs);
    redraw();
  };

  const setState = (state: ViewState) => {
    frame.state = state;
    frame.connection = "connected";
    stdout.write(`\x1b]0;varys${state.place.name === "" ? "" : ` · ${state.place.name}`}\x07`);
    redraw();
  };

  /** Follows Varys, reconnecting when it restarts, until the view closes. */
  const watch = async () => {
    while (!stopWatching.signal.aborted) {
      try {
        await client.watch(setState, stopWatching.signal);
        if (frame.connection === "connected") frame.connection = "connecting";
      } catch (error) {
        if (!(error instanceof NotRunningError)) {
          frame.notice = error instanceof Error ? error.message : String(error);
        }
        if (child === undefined && frame.connection !== "stopping") {
          frame.connection = "not running";
        }
      }
      redraw();
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
  };

  const start = () => {
    if (child !== undefined) return;
    startLog.length = 0;
    frame.connection = "starting";
    frame.ownsVarys = true;
    const started = options.startVarys();
    child = started;
    const collect = (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split(/\r?\n/)) {
        if (line.trim() !== "") startLog.push(line);
      }
      startLog.splice(0, Math.max(0, startLog.length - maxStartLog));
      if (frame.connection === "starting") redraw();
    };
    started.stdout?.on("data", collect);
    started.stderr?.on("data", collect);
    started.once("exit", () => {
      child = undefined;
      frame.ownsVarys = false;
      if (!quitting) frame.connection = "not running";
      redraw();
    });
    redraw();
  };

  const send = async (text: string) => {
    frame.input = "";
    redraw();
    try {
      await client.type(text);
      notice("sent");
    } catch (error) {
      frame.input = text;
      notice(error instanceof Error ? error.message : String(error));
    }
  };

  // Full screen, cursor hidden, keys one at a time.
  emitKeypressEvents(stdin);
  stdin.setRawMode?.(true);
  stdin.resume();
  stdout.write("\x1b[?1049h\x1b[?25l");
  const restore = () => stdout.write("\x1b[?25h\x1b[?1049l\x1b]0;\x07");
  process.once("exit", restore);

  const clock = setInterval(redraw, 1000);
  stdout.on("resize", redraw);
  void watch();
  draw();

  const exitCode = await new Promise<number>((resolve) => {
    const quit = async () => {
      if (quitting) return;
      quitting = true;
      stdin.off("keypress", onKey);
      const running = child;
      if (running !== undefined) {
        // Started here, so it stops here, as Ctrl+C would stop `varys start`.
        frame.connection = "stopping";
        draw();
        const exited = new Promise<void>((done) => running.once("exit", () => done()));
        running.kill("SIGINT");
        const timer = setTimeout(() => running.kill("SIGKILL"), stopWaitMs);
        await exited;
        clearTimeout(timer);
      }
      resolve(0);
    };
    const onKey = (text: string | undefined, key: Key | undefined) => {
      const action = keyAction(key ?? {}, text, frame.input, frame.connection);
      switch (action.type) {
        case "input":
          frame.input = action.input;
          redraw();
          return;
        case "send":
          void send(action.text);
          return;
        case "toggle":
          frame.pane = frame.pane === "log" ? "conversation" : "log";
          redraw();
          return;
        case "start":
          start();
          return;
        case "quit":
          void quit();
          return;
        case "none":
          return;
      }
    };
    stdin.on("keypress", onKey);
  });

  stopWatching.abort();
  clearInterval(clock);
  clearTimeout(drawing);
  clearTimeout(noticeTimer);
  stdout.off("resize", redraw);
  stdin.setRawMode?.(false);
  stdin.pause();
  restore();
  process.off("exit", restore);
  return exitCode;
}

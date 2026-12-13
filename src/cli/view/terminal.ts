import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, open as openFile, readdir, writeFile } from "node:fs/promises";
import { constants, homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { emitKeypressEvents } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import qrcode from "qrcode-generator";
import { defaultAgentId, findAgentKind } from "../../agents/kinds.js";
import { hasClaudeDesktop, openElsewhere, openInClaudeDesktop } from "../../chats/desktop-app.js";
import { type ControlClient, NotRunningError } from "../../control/control-client.js";
import type { ViewState } from "../../control/control-protocol.js";
import type { VarysPaths } from "../../core/paths.js";
import { errorMessage } from "../../core/unknown.js";
import { createDayBook, dayBookFile } from "../../memory/day-session.js";
import {
  computerCameras,
  turnComputerCameraOff,
  turnComputerCameraOn,
} from "../../setup/computer-camera.js";
import { openUrl } from "../open-url.js";
import { stopStartedVarys } from "../stop-varys.js";
import { openables } from "./agents.js";
import { type Connection, type Frame, type Openable, panelRoles } from "./frame.js";
import { nextDevice } from "./overlays.js";
import { renderBoot, renderView } from "./render.js";
import { colorLevel, type Theme, themes, withoutControls } from "./text.js";

// The terminal view `varys` opens: it reads the running Varys's state over the control endpoint
// (app/view-source.ts gathers it), draws a frame with render.ts several times a second, and turns
// keys into actions such as pairing a phone, picking a device or opening a session. The panels are
// drawn in agents.ts, flow.ts, panels.ts and overlays.ts.

/** A key as Node's readline reports it. */
export interface Key {
  name?: string;
  ctrl?: boolean;
  meta?: boolean;
  sequence?: string;
}

export type KeyAction =
  | { type: "move"; by: number }
  | { type: "open" }
  | { type: "routine" }
  | { type: "behaviour" }
  | { type: "camera" }
  | { type: "webcam" }
  | { type: "console" }
  | { type: "devices" }
  | { type: "closeDevices" }
  | { type: "deviceRole"; by: number }
  | { type: "deviceCycle"; by: number }
  | { type: "pair" }
  | { type: "unpair" }
  | { type: "theme" }
  | { type: "toggle" }
  | { type: "help" }
  | { type: "closeHelp" }
  | { type: "start" }
  | { type: "askQuit" }
  | { type: "quit" }
  | { type: "none" };

/** What a key press does. There is no typing: talking is how to reach Varys. */
export function keyAction(
  key: Key,
  connection: Connection,
  pairing: boolean,
  devices = false,
  help = false,
): KeyAction {
  if (key.ctrl === true && (key.name === "c" || key.name === "d")) return { type: "quit" };
  // The keys panel: any key closes it, so nothing done there by mistake.
  if (help) return { type: "closeHelp" };
  if (key.sequence === "?") return { type: "help" };
  if (pairing) {
    return key.name === "escape" || key.name === "p" || key.name === "q"
      ? { type: "unpair" }
      : { type: "none" };
  }
  if (devices) {
    switch (key.name) {
      case "escape":
      case "d":
      case "q":
        return { type: "closeDevices" };
      case "up":
      case "k":
        return { type: "deviceRole", by: -1 };
      case "down":
      case "j":
        return { type: "deviceRole", by: 1 };
      case "left":
      case "h":
        return { type: "deviceCycle", by: -1 };
      case "right":
      case "l":
      case "return":
      case "enter":
        return { type: "deviceCycle", by: 1 };
      default:
        return { type: "none" };
    }
  }
  // A single Esc or q only asks: a slip, or a script sending keys to the window in front, must not
  // quit Varys. A second press soon after quits; Ctrl+C quits at once. Readline joins Esc pressed
  // twice within half a second into one key, which quits too.
  if (key.name === "escape" && key.sequence?.startsWith("\x1b\x1b") === true) {
    return { type: "quit" };
  }
  if (key.name === "escape" || key.name === "q") return { type: "askQuit" };
  if (key.name === "t") return { type: "theme" };
  if (connection === "not running") {
    if (key.name === "return" || key.name === "enter" || key.name === "s") return { type: "start" };
    return { type: "none" };
  }
  if (connection !== "connected") return { type: "none" };
  switch (key.name) {
    case "up":
    case "k":
      return { type: "move", by: -1 };
    case "down":
    case "j":
      return { type: "move", by: 1 };
    case "return":
    case "enter":
      return { type: "open" };
    case "n":
      return { type: "routine" };
    case "e":
      return { type: "behaviour" };
    case "c":
      return { type: "camera" };
    case "w":
      return { type: "webcam" };
    case "o":
      return { type: "console" };
    case "d":
      return { type: "devices" };
    case "p":
      return { type: "pair" };
    case "tab":
      return { type: "toggle" };
    default:
      return { type: "none" };
  }
}

/** A shell word, quoted so the shell passes it on as is. */
function quote(word: string): string {
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

/** A command to run in a new terminal window, in a folder. */
export interface Launch {
  folder: string;
  command: string;
}

/** Where the routine format is described, beside the Varys skill. */
const routineFormat = fileURLToPath(
  new URL("../../../plugin/skills/varys/references/routine-format.md", import.meta.url),
);

/** The command that reopens a row of AGENTS: a session or task where it left off, or Varys's own. */
export function openCommand(
  target: Openable,
  paths: Pick<VarysPaths, "agent">,
): Launch | undefined {
  if (target.kind === "varys") return { folder: paths.agent, command: "claude --continue" };
  // A task Varys started runs in a project's folder or its own; until its session is known,
  // the latest session there is the closest.
  const session =
    target.kind === "session"
      ? target.session
      : { ...target.task, folder: target.task.folder ?? paths.agent };
  if (session.folder === undefined) return undefined;
  if (session.harness === "codex") {
    return {
      folder: session.folder,
      command:
        session.sessionId === undefined
          ? "codex resume --last"
          : `codex resume ${quote(session.sessionId)}`,
    };
  }
  return {
    folder: session.folder,
    command:
      session.sessionId === undefined
        ? "claude --continue"
        : `claude --resume ${quote(session.sessionId)}`,
  };
}

/**
 * Where Claude Code saved a session: the folder it ran in, from its transcript, or undefined
 * if no transcript has that id. `claude --resume` only finds a session from that folder.
 */
async function savedSession(
  sessionId: string,
  claudeProjects = join(homedir(), ".claude", "projects"),
): Promise<{ folder: string | undefined } | undefined> {
  let dirs: string[];
  try {
    dirs = await readdir(claudeProjects);
  } catch {
    return undefined;
  }
  for (const dir of dirs) {
    let handle: Awaited<ReturnType<typeof openFile>>;
    try {
      handle = await openFile(join(claudeProjects, dir, `${sessionId}.jsonl`), "r");
    } catch {
      continue;
    }
    try {
      const buffer = Buffer.alloc(64 * 1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const cwd = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(buffer.toString("utf8", 0, bytesRead))?.[1];
      return { folder: cwd === undefined ? undefined : (JSON.parse(`"${cwd}"`) as string) };
    } finally {
      await handle.close();
    }
  }
  return undefined;
}

/**
 * Opens a Claude Code session where Claude Code saved it. A session it never saved (say it was
 * stopped before its first answer) opens the list of the folder's sessions instead.
 */
export async function resumable(
  launch: Launch,
  claudeProjects?: string,
): Promise<{ launch: Launch; note?: string }> {
  const id = /^claude --resume '((?:[^']|'\\'')*)'$/
    .exec(launch.command)?.[1]
    ?.replace(/'\\''/g, "'");
  if (id === undefined) return { launch };
  const saved = await savedSession(id, claudeProjects);
  if (saved === undefined) {
    return {
      launch: { folder: launch.folder, command: "claude --resume" },
      note: "that session wasn't saved; pick one from the list",
    };
  }
  return { launch: { ...launch, folder: saved.folder ?? launch.folder } };
}

/** The user's agent in Varys's folder, told how routines and Varys's behaviour are kept. */
export function setupCommand(
  what: "routine" | "behaviour",
  paths: Pick<VarysPaths, "home" | "routines" | "agent">,
  agent: string = defaultAgentId,
): Launch | undefined {
  const brief = [
    "Varys gives the user's agents the microphone, camera and speaker on this computer. Help the user shape it by talking with them here.",
    `Routines are Markdown files in ${paths.routines}, one per routine. Their format is described in ${routineFormat}; read it before writing one.`,
    `How Varys behaves and speaks is written in ${join(paths.agent, "AGENTS.md")}.`,
    "Ask what they want in plain words, show the change before saving it, and keep edits small.",
    "Varys picks up saved routines by itself; a change to AGENTS.md applies from the next conversation.",
  ].join(" ");
  const ask =
    what === "routine"
      ? "I'd like to make a new routine."
      : "I'd like to change how Varys behaves.";
  const command = findAgentKind(agent)?.newSessionCommand?.(brief, ask);
  return command === undefined ? undefined : { folder: paths.agent, command };
}

/**
 * The Claude Code chat `launch` reopens, if it only reopens one: its session, or the latest in
 * its folder (`sessionId` undefined). Undefined for anything else, such as a new chat.
 */
export function claudeChat(launch: Launch): { sessionId: string | undefined } | undefined {
  if (launch.command === "claude --continue") return { sessionId: undefined };
  const id = /^claude --resume '((?:[^']|'\\'')*)'$/.exec(launch.command)?.[1];
  return id === undefined ? undefined : { sessionId: id.replace(/'\\''/g, "'") };
}

/** Today's chat with Varys, as `claude --resume` opens it, if Claude Code holds one today. */
function todayChat(paths: Pick<VarysPaths, "home" | "agent">): Launch | undefined {
  const book = createDayBook({ file: dayBookFile(paths) });
  const saved = book.saved();
  if (saved?.agent !== "claude-code" || saved.day !== book.dayOf(Date.now())) return undefined;
  return { folder: paths.agent, command: `claude --resume ${quote(saved.sessionId)}` };
}

/**
 * A chat moved into the Claude desktop app, which runs it from then on: when it is today's chat
 * with Varys, Varys carries the day on in a copy of it.
 */
function movedToDesktop(paths: Pick<VarysPaths, "home">, sessionId: string | undefined): void {
  if (sessionId === undefined) return;
  const book = createDayBook({ file: dayBookFile(paths) });
  const saved = book.saved();
  if (saved?.sessionId === sessionId) book.save({ ...saved, handedOver: true });
}

/**
 * Writes a script that runs `line` and then is gone, in a fresh folder only the user can open, so
 * no one else can put a file or a link where the script goes. Gives back the script's path.
 */
export async function launchScript(line: string): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "varys-open-"));
  const script = join(folder, "open.sh");
  await writeFile(script, `#!/bin/sh\nrm -rf ${quote(folder)}\n${line}\n`, {
    mode: 0o700,
    flag: "wx",
  });
  return script;
}

/**
 * Opens what `launch` runs: a Claude Code chat in the Claude desktop app where it is installed,
 * so the chat stays in its list; else a new Terminal window, on a Mac; elsewhere says what to run.
 */
async function openWindow(
  launch: Launch,
  moved?: (sessionId: string | undefined) => void,
): Promise<string> {
  const chat = claudeChat(launch);
  if (chat !== undefined && hasClaudeDesktop()) {
    try {
      await openInClaudeDesktop(chat.sessionId, launch.folder);
      moved?.(chat.sessionId);
      return "opened in the Claude app";
    } catch (error) {
      // Open in Varys or elsewhere: a terminal would write the same chat at the same time.
      if (error instanceof Error && error.message === openElsewhere) {
        return `couldn't open it in the Claude app: ${openElsewhere}`;
      }
      // An older Claude Code without --desktop: a terminal still works.
    }
  }
  const line = `cd ${quote(launch.folder)} && ${launch.command}`;
  if (process.platform !== "darwin") return `Run: ${line}`;
  // A script file keeps the quoting out of AppleScript.
  const script = await launchScript(line);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      "osascript",
      [
        "-e",
        `tell application "Terminal" to do script "sh ${script.replace(/["\\]/g, "\\$&")}"`,
        "-e",
        'tell application "Terminal" to activate',
      ],
      { stdio: "ignore" },
    );
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`osascript exited with ${code}`)),
    );
  });
  return "opened in a new Terminal window";
}

/** The QR code's modules for `text`, row by row. */
function qrModules(text: string): boolean[][] {
  const code = qrcode(0, "M");
  code.addData(text);
  code.make();
  const count = code.getModuleCount();
  return Array.from({ length: count }, (_, row) =>
    Array.from({ length: count }, (_, column) => code.isDark(row, column)),
  );
}

export interface ViewOptions {
  client: ControlClient;
  stdin: NodeJS.ReadStream;
  stdout: NodeJS.WriteStream;
  env: NodeJS.ProcessEnv;
  paths: Pick<VarysPaths, "home" | "routines" | "agent" | "config">;
  /** The user's agent, by its id, which opens to make a routine or change how Varys behaves. */
  agent?: string;
  /** Starts Varys in the background, for when it isn't running yet. */
  startVarys: () => ChildProcess;
  /** A Varys already started for this view, e.g. by setup; the view stops it when it quits. */
  varys?: ChildProcess;
  /** How long the start-up logo shows. Defaults to 700 ms. */
  bootMs?: number;
}

const retryMs = 1000;
const noticeMs = 4000;
const maxStartLog = 200;
const stopWaitMs = 15_000;
const tickMs = 150;

/**
 * The live view `varys` opens in a terminal: who is talking, what Varys sends where and what
 * comes back, the agents, routines and devices. Resolves with the exit code once the user quits.
 */
export async function runView(options: ViewOptions): Promise<number> {
  const { client, stdin, stdout } = options;
  const level = colorLevel(stdout.getColorDepth?.() ?? 1, options.env);
  let theme: Theme = level === "none" ? "plain" : "neon";
  const frame: Frame = {
    connection: "connecting",
    selected: 0,
    pane: "flow",
    ownsVarys: false,
  };
  const startLog: string[] = [];
  let child: ChildProcess | undefined;
  let noticeTimer: NodeJS.Timeout | undefined;
  let drawing: NodeJS.Timeout | undefined;
  let quitting = false;
  /** When Esc or q was last pressed, so a second press soon after quits. */
  let quitAskedAt: number | undefined;
  /** Set once the terminal is given back; nothing is drawn after. */
  let closed = false;
  let tick = 0;
  const bootStart = Date.now();
  const bootMs = options.bootMs ?? 700;
  const stopWatching = new AbortController();

  const draw = () => {
    drawing = undefined;
    const now = Date.now();
    const sizes = {
      columns: stdout.columns ?? 80,
      rows: stdout.rows ?? 24,
      now,
      level,
      theme,
      home: homedir(),
      tick,
    };
    const lines =
      now - bootStart < bootMs
        ? renderBoot((now - bootStart) / bootMs, sizes)
        : renderView(
            // Everything shown comes through here: Varys's state, its output and the notices.
            withoutControls({ ...frame, ...(startLog.length === 0 ? {} : { startLog }) }),
            sizes,
          );
    // Drawn in one write, inside a synchronized update where the terminal supports it.
    stdout.write(
      `\x1b[?2026h\x1b[H${lines.map((line) => `${line}\x1b[K`).join("\r\n")}\x1b[J\x1b[?2026l`,
    );
  };
  const redraw = () => {
    if (closed) return;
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
  const failed = (error: unknown) => notice(errorMessage(error));

  const setState = (state: ViewState) => {
    frame.state = state;
    frame.connection = "connected";
    frame.selected = Math.min(frame.selected, Math.max(0, openables(state).length - 1));
    redraw();
  };

  /** Follows Varys, reconnecting when it restarts, until the view closes. */
  const watch = async () => {
    while (!stopWatching.signal.aborted) {
      try {
        await client.watch(setState, stopWatching.signal);
        if (stopWatching.signal.aborted) return;
        if (frame.connection === "connected") frame.connection = "connecting";
      } catch (error) {
        if (stopWatching.signal.aborted) return;
        if (!(error instanceof NotRunningError)) {
          frame.notice = errorMessage(error);
        }
        if (child === undefined && frame.connection !== "stopping") {
          frame.connection = "not running";
        }
      }
      redraw();
      await sleep(retryMs, undefined, { signal: stopWatching.signal }).catch(() => undefined);
    }
  };

  const start = () => {
    if (child !== undefined) return;
    own(options.startVarys());
  };
  const own = (started: ChildProcess) => {
    startLog.length = 0;
    frame.connection = "starting";
    frame.ownsVarys = true;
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
    const ended = () => {
      if (child !== started) return;
      child = undefined;
      frame.ownsVarys = false;
      if (!quitting) frame.connection = "not running";
      redraw();
    };
    started.once("exit", ended);
    // It couldn't start at all, e.g. once an update took away the Node it runs with: no exit
    // follows, and s tries again.
    started.once("error", (error) => {
      ended();
      failed(error);
    });
    redraw();
  };

  const launch = async (what: Launch | undefined) => {
    if (what === undefined) {
      notice("that session's folder isn't known");
      return;
    }
    try {
      notice(await openWindow(what, (id) => movedToDesktop(options.paths, id)));
    } catch (error) {
      failed(error);
    }
  };

  const open = async () => {
    const target = openables(frame.state)[frame.selected];
    if (target === undefined) return;
    // In the desktop app, Varys's own row opens today's chat, when there is one.
    const command =
      (target.kind === "varys" && hasClaudeDesktop() ? todayChat(options.paths) : undefined) ??
      openCommand(target, options.paths);
    if (command === undefined) {
      await launch(undefined);
      return;
    }
    const checked = await resumable(command);
    await launch(checked.launch);
    if (checked.note !== undefined) notice(checked.note);
  };

  /** Moves the place's camera on to its next one. */
  const nextCamera = async () => {
    try {
      const places = await client.places();
      const place = places.find((each) => each.id === frame.state?.place.id) ?? places[0];
      const cameras = place?.options.camera ?? [];
      if (place === undefined || cameras.length === 0) {
        notice("no camera yet: w turns on this computer's camera, p pairs a phone");
        return;
      }
      const at = cameras.findIndex((camera) => camera.id === place.using.camera?.id);
      const next = cameras[(at + 1) % cameras.length];
      if (next === undefined) return;
      if (cameras.length === 1 && at === 0) {
        notice(`${next.name} is the only camera`);
        return;
      }
      await client.use({ role: "camera", device: next.id, place: place.id });
      notice(`camera: ${next.name}`);
    } catch (error) {
      failed(error);
    }
  };

  /** Turns this computer's own camera on as Varys's eyes, or off when it is on. */
  let switching = false;
  const toggleWebcam = async () => {
    if (switching) return;
    switching = true;
    const context = { paths: options.paths, client, log: notice };
    try {
      if ((await computerCameras(options.paths.config)).length > 0) {
        const names = await turnComputerCameraOff(context);
        notice(`camera off: Varys stopped looking through ${names.join(" and ")}`);
        return;
      }
      notice("turning on this computer's camera…");
      const result = await turnComputerCameraOn(context);
      notice(
        !result.ok
          ? result.reason
          : result.state === "on"
            ? `camera on: Varys looks through ${result.name}; w turns it off`
            : `${result.name} isn't on yet; Tab shows Varys's log`,
      );
    } catch (error) {
      failed(error);
    } finally {
      switching = false;
    }
  };

  /** Opens the console in the browser, its link carrying the key, to turn a camera on there. */
  const openConsole = async () => {
    const url = frame.state?.consoleUrl;
    if (url === undefined) {
      notice("Varys has no console yet");
      return;
    }
    try {
      await openUrl(url);
      notice("opened the console in your browser: click Start camera and microphone");
    } catch (error) {
      failed(error);
    }
  };

  /** Asks Varys for the place's devices again, for the devices panel. */
  const loadDevices = async () => {
    try {
      const places = await client.places();
      const place = places.find((each) => each.id === frame.state?.place.id) ?? places[0];
      if (frame.devices === undefined) return;
      if (place === undefined) {
        notice("no devices yet: pair a phone with p, or open the console");
        delete frame.devices;
      } else {
        frame.devices.place = place;
      }
      redraw();
    } catch (error) {
      failed(error);
    }
  };

  /** Moves the picked role on to its next device, or back to automatic, and keeps it. */
  const cycleDevice = async (by: number) => {
    const panel = frame.devices;
    const place = panel?.place;
    const role = panelRoles[panel?.role ?? 0];
    if (panel === undefined || place === undefined || role === undefined) return;
    const next = nextDevice(place, role, by);
    try {
      await client.use({
        role,
        place: place.id,
        device: next?.id,
      });
      await loadDevices();
    } catch (error) {
      failed(error);
    }
  };

  const pair = async () => {
    try {
      const { links, expiresAt } = await client.pair();
      const link = links[0];
      if (link === undefined) {
        notice("no address a phone can reach");
        return;
      }
      frame.pairing = { link, expiresAt, modules: qrModules(link) };
      redraw();
    } catch (error) {
      failed(error);
    }
  };

  // Full screen, cursor hidden, keys one at a time.
  emitKeypressEvents(stdin);
  stdin.setRawMode?.(true);
  stdin.resume();
  stdout.write("\x1b[?1049h\x1b[?25l");
  const restore = () => stdout.write("\x1b[?25h\x1b[?1049l");
  process.once("exit", restore);
  // Once the terminal window is closed, writing to it fails; that must not end the view before
  // it has stopped the Varys it started. Kept after the view: its last writes can fail too.
  stdout.on("error", () => {});

  const clock = setInterval(() => {
    tick += 1;
    if (frame.pairing !== undefined && Date.now() > frame.pairing.expiresAt) delete frame.pairing;
    // A phone that connects or turns its camera on shows up in the panel within two seconds.
    if (frame.devices !== undefined && tick % 13 === 0) void loadDevices();
    redraw();
  }, tickMs);
  stdout.on("resize", redraw);
  if (options.varys !== undefined && options.varys.exitCode === null) own(options.varys);
  void watch();
  draw();

  // A signal from outside quits as q does, so a Varys started here stops and the terminal comes
  // back as it was: SIGHUP when the window closes, SIGTERM from `kill`, SIGINT from `kill -INT`.
  // Left to Node, they end the process at once, the screen still in the view's mode.
  const signals = ["SIGHUP", "SIGINT", "SIGTERM"] as const;
  let onSignal: (signal: NodeJS.Signals) => void = () => {};

  const exitCode = await new Promise<number>((resolve) => {
    const quit = async (code = 0) => {
      if (quitting) return;
      quitting = true;
      stdin.off("keypress", onKey);
      const running = child;
      if (running !== undefined) {
        // Started here, so it stops here, as Ctrl+C would stop `varys start`.
        frame.connection = "stopping";
        draw();
        const exited = new Promise<void>((done) => running.once("exit", () => done()));
        const timer = setTimeout(() => running.kill("SIGKILL"), stopWaitMs);
        await stopStartedVarys(running, client);
        await exited;
        clearTimeout(timer);
      }
      resolve(code);
    };
    // The shell's convention: 128 plus the signal's number.
    onSignal = (signal) => void quit(128 + constants.signals[signal]);
    for (const signal of signals) process.on(signal, onSignal);
    const onKey = (_text: string | undefined, key: Key | undefined) => {
      const action = keyAction(
        key ?? {},
        frame.connection,
        frame.pairing !== undefined,
        frame.devices !== undefined,
        frame.help === true,
      );
      // Only a second Esc or q right after the first quits; any other key in between starts over.
      const askedAt = quitAskedAt;
      quitAskedAt = undefined;
      switch (action.type) {
        case "move": {
          const count = openables(frame.state).length;
          if (count > 0) frame.selected = (frame.selected + action.by + count) % count;
          redraw();
          return;
        }
        case "open":
          void open();
          return;
        case "routine":
        case "behaviour": {
          const setup = setupCommand(action.type, options.paths, options.agent);
          if (setup === undefined) notice("your agent can't be opened from here");
          else void launch(setup);
          return;
        }
        case "camera":
          void nextCamera();
          return;
        case "webcam":
          void toggleWebcam();
          return;
        case "console":
          void openConsole();
          return;
        case "pair":
          void pair();
          return;
        case "devices":
          frame.devices = { role: 0 };
          redraw();
          void loadDevices();
          return;
        case "closeDevices":
          delete frame.devices;
          redraw();
          return;
        case "deviceRole":
          if (frame.devices !== undefined) {
            const count = panelRoles.length;
            frame.devices.role = (frame.devices.role + action.by + count) % count;
            redraw();
          }
          return;
        case "deviceCycle":
          void cycleDevice(action.by);
          return;
        case "unpair":
          delete frame.pairing;
          redraw();
          return;
        case "theme":
          theme = themes[(themes.indexOf(theme) + 1) % themes.length] ?? "neon";
          notice(`theme: ${theme}`);
          return;
        case "toggle":
          frame.pane = frame.pane === "log" ? "flow" : "log";
          redraw();
          return;
        case "help":
          frame.help = true;
          redraw();
          return;
        case "closeHelp":
          delete frame.help;
          redraw();
          return;
        case "start":
          start();
          return;
        case "askQuit":
          if (askedAt !== undefined && Date.now() - askedAt < noticeMs) {
            void quit();
            return;
          }
          quitAskedAt = Date.now();
          notice(
            `${key?.name === "q" ? "q" : "esc"} again to ${frame.ownsVarys ? "stop Varys and quit" : "quit"}`,
          );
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

  closed = true;
  for (const signal of signals) process.off(signal, onSignal);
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

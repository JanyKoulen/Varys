import { execFile } from "node:child_process";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { errorCode } from "../core/unknown.js";

/**
 * What macOS lets Varys's chats do on this Mac. Each switch is for the app Varys runs in: the
 * terminal that started it, as the agents it runs count as part of that app to macOS. Without
 * them, a chat can open apps but can't read what they show, press anything in them, see the
 * screen or read other apps' files, and macOS only says "not allowed".
 */

/** One switch in System Settings > Privacy & Security. */
export interface MacPermission {
  id: "accessibility" | "automation" | "screen" | "files";
  /** Its name in System Settings. */
  title: string;
  /** What Varys's chats can do with it, in a few plain words. */
  gives: string;
  /** Its name, short enough for a list: "Screen Recording". */
  name: string;
  /** What it is for, short enough for a list: "lets a chat …". */
  why: string;
  /** The System Settings page with the switch. */
  settings: string;
  /** How macOS words a refusal of it, for the chats to recognize. */
  refusal: string;
  /** Whether macOS takes the switch only once the app is quit and opened again. */
  needsRestart: boolean;
}

const pane = (anchor: string) =>
  `x-apple.systempreferences:com.apple.preference.security?Privacy_${anchor}`;

export const macPermissions: readonly MacPermission[] = [
  {
    id: "accessibility",
    title: "Accessibility",
    name: "Accessibility",
    gives: "read what your apps show and press buttons and keys in them",
    why: "lets a chat read and click in your apps",
    settings: pane("Accessibility"),
    refusal: "not allowed assistive access, or not allowed to send keystrokes",
    needsRestart: false,
  },
  {
    id: "automation",
    title: "Automation",
    name: "Automation",
    gives: "control your apps with AppleScript, such as playing music or opening a chat",
    why: "lets a chat run AppleScript in your apps",
    settings: pane("Automation"),
    refusal: "not authorized to send Apple events",
    needsRestart: false,
  },
  {
    id: "screen",
    title: "Screen & System Audio Recording",
    name: "Screen Recording",
    gives: "take a screenshot to see what is on your screen",
    why: "lets a chat see your screen when you ask",
    settings: pane("ScreenCapture"),
    refusal: "a screenshot that fails or shows only the desktop background",
    needsRestart: true,
  },
  {
    id: "files",
    title: "Full Disk Access",
    name: "Full Disk Access",
    gives: "read other apps' data on disk, such as your messages, mail and notes",
    why: "lets a chat read your messages and mail",
    settings: pane("AllFiles"),
    refusal: "Operation not permitted when reading another app's files",
    needsRestart: true,
  },
];

/**
 * The microphone switch for the app Varys runs in. On a Mac, Varys hears through a small helper
 * of its own (see sensors/mac-audio.ts), which counts as part of that app too.
 */
export const microphoneSettings = pane("Microphone");

/** Whether the app Varys runs in may use the microphone, or that macOS hasn't asked yet. */
export type MicrophoneAccess = "allowed" | "denied" | "unasked";

/** The page in System Settings where Accessibility is turned on for an app. */
export const accessibilitySettings = pane("Accessibility");

/**
 * Apps a terminal runs in, by their bundle id, as System Settings lists them. macOS gives an
 * app's processes `__CFBundleIdentifier`, which tells apart what TERM_PROGRAM names alike:
 * Cursor and Windsurf call themselves "vscode" there, and tmux names itself, not the app.
 */
const appNames: Record<string, string> = {
  "com.apple.Terminal": "Terminal",
  "com.googlecode.iterm2": "iTerm",
  "com.mitchellh.ghostty": "Ghostty",
  "dev.warp.Warp-Stable": "Warp",
  "com.microsoft.VSCode": "Visual Studio Code",
  "com.microsoft.VSCodeInsiders": "Visual Studio Code - Insiders",
  "com.todesktop.230313mzl4w4u92": "Cursor",
  "com.exafunction.windsurf": "Windsurf",
  "dev.zed.Zed": "Zed",
  "com.github.wez.wezterm": "WezTerm",
  "co.zeit.hyper": "Hyper",
  "com.anthropic.claudefordesktop": "Claude",
  "com.vscodium": "VSCodium",
};

/** What TERM_PROGRAM says for more than one app, or for none: the bundle id says which. */
const unclearPrograms = new Set(["vscode", "tmux"]);

/** Terminal apps by the name they give themselves in TERM_PROGRAM. */
const terminalNames: Record<string, string> = {
  Apple_Terminal: "Terminal",
  "iTerm.app": "iTerm",
  ghostty: "Ghostty",
  WarpTerminal: "Warp",
  vscode: "Visual Studio Code",
  WezTerm: "WezTerm",
  Hyper: "Hyper",
  tabby: "Tabby",
  "claude-desktop": "Claude",
};

/**
 * The app Varys runs in, as System Settings lists it, when the terminal says which it is.
 * Without TERM_PROGRAM it isn't a terminal the user opened (an agent's own shell, say), where
 * the bundle id may name an app other than the one macOS asks about, so it names none.
 */
export function appRunningVarys(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const program = env.TERM_PROGRAM;
  if (program === undefined || program === "") return undefined;
  const bundle = env.__CFBundleIdentifier;
  if (unclearPrograms.has(program) && bundle !== undefined && appNames[bundle] !== undefined) {
    return appNames[bundle];
  }
  if (program === "tmux") return undefined;
  return terminalNames[program] ?? program;
}

/** "turn on Terminal in System Settings > Privacy & Security > Accessibility". */
export function switchAdvice(app: string | undefined, title = "Accessibility"): string {
  const which = app === undefined ? "the app you start Varys from" : app;
  return `turn on ${which} in System Settings > Privacy & Security > ${title}`;
}

/** Kept for the Accessibility line: what to turn on, in plain words. */
export function accessibilityAdvice(app: string | undefined): string {
  return switchAdvice(app);
}

/** Runs a short script with osascript and gives back what it printed. */
export type RunScript = (
  script: string,
  language?: "JavaScript" | "AppleScript",
) => Promise<string>;

const runScript: RunScript = (script, language = "JavaScript") =>
  new Promise((resolve, reject) => {
    execFile(
      "osascript",
      ["-l", language, "-e", script],
      // An Automation question waits for the user, so it gets time to be answered.
      { timeout: 60_000 },
      (error, stdout, stderr) =>
        error ? reject(new Error(`${stderr}`.trim() || error.message)) : resolve(stdout.trim()),
    );
  });

/** Reads a little of a file only Full Disk Access opens: "denied" without it. */
export type ProbeFile = (path: string) => Promise<"read" | "denied" | "missing">;

const probeFile: ProbeFile = async (path) => {
  try {
    const handle = await open(path, "r");
    await handle.close();
    return "read";
  } catch (error) {
    const code = errorCode(error);
    return code === "EPERM" || code === "EACCES" ? "denied" : "missing";
  }
};

/**
 * Files only Full Disk Access opens, the first one that exists deciding. macOS has no call that
 * says whether it is on, so this is how it is told (Apple's own advice is to try reading what
 * needs it). macOS's permissions list for the whole Mac comes first: it is on every Mac, while
 * the user's own copy is gone on newer versions of macOS.
 */
export const fullDiskFiles = [
  "/Library/Application Support/com.apple.TCC/TCC.db",
  "~/Library/Application Support/com.apple.TCC/TCC.db",
  "~/Library/Safari/Bookmarks.plist",
  "~/Library/Messages/chat.db",
] as const;

/**
 * The scripts that read a switch. Screen Recording's calls are bound by hand, as the bridge
 * osascript uses no longer knows them on newer versions of macOS, and AVCaptureDevice is found
 * by its name for the same reason ("soun" is AVMediaTypeAudio).
 */
const scripts = {
  accessibility: "ObjC.import('ApplicationServices'); $.AXIsProcessTrusted()",
  askAccessibility:
    "ObjC.import('ApplicationServices'); $.AXIsProcessTrustedWithOptions($({AXTrustedCheckOptionPrompt: true}))",
  screen:
    "ObjC.import('CoreGraphics'); ObjC.bindFunction('CGPreflightScreenCaptureAccess', ['bool', []]); $.CGPreflightScreenCaptureAccess()",
  askScreen:
    "ObjC.import('CoreGraphics'); ObjC.bindFunction('CGRequestScreenCaptureAccess', ['bool', []]); $.CGRequestScreenCaptureAccess()",
  microphone:
    "ObjC.import('AVFoundation'); $.NSClassFromString('AVCaptureDevice').authorizationStatusForMediaType('soun')",
};

export interface CheckOptions {
  platform?: NodeJS.Platform;
  run?: RunScript;
  probe?: ProbeFile;
  home?: string;
}

const yesNo = (said: string) => (said === "true" ? true : said === "false" ? false : undefined);

/**
 * Whether a switch is on for the app Varys runs in, without asking: undefined when that can't be
 * told without macOS asking the user, or not on a Mac.
 */
export async function checkPermission(
  id: MacPermission["id"],
  options: CheckOptions = {},
): Promise<boolean | undefined> {
  if ((options.platform ?? process.platform) !== "darwin") return undefined;
  const run = options.run ?? runScript;
  try {
    switch (id) {
      case "accessibility":
        return yesNo(await run(scripts.accessibility));
      case "screen":
        return yesNo(await run(scripts.screen));
      case "files": {
        const home = options.home ?? homedir();
        for (const file of fullDiskFiles) {
          const path = file.startsWith("~/") ? join(home, file.slice(2)) : file;
          const read = await (options.probe ?? probeFile)(path);
          if (read !== "missing") return read === "read";
        }
        return undefined;
      }
      case "automation":
        // Checking asks the user the first time, so only `askPermission` does it.
        return undefined;
    }
  } catch {
    return undefined;
  }
}

/** AVAuthorizationStatus: not asked yet, restricted (by whoever manages the Mac), denied, allowed. */
const microphoneStatuses: Record<string, MicrophoneAccess> = {
  "0": "unasked",
  "1": "denied",
  "2": "denied",
  "3": "allowed",
};

/**
 * Whether the app Varys runs in may use the microphone, without asking: undefined when that
 * can't be told, or not on a Mac. macOS asks the first time the helper listens.
 */
export async function checkMicrophone(
  options: Omit<CheckOptions, "probe" | "home"> = {},
): Promise<MicrophoneAccess | undefined> {
  if ((options.platform ?? process.platform) !== "darwin") return undefined;
  try {
    const status = await (options.run ?? runScript)(scripts.microphone);
    return microphoneStatuses[status];
  } catch {
    return undefined;
  }
}

/**
 * Asks macOS for a switch the way it asks itself, where it can: its own dialog for
 * Accessibility, Screen Recording and Automation (of System Events, which reads and presses
 * things in every app). Resolves with whether it is on now, as far as can be told.
 */
export async function askPermission(
  id: MacPermission["id"],
  options: CheckOptions = {},
): Promise<boolean | undefined> {
  if ((options.platform ?? process.platform) !== "darwin") return undefined;
  const run = options.run ?? runScript;
  try {
    switch (id) {
      case "accessibility":
        return yesNo(await run(scripts.askAccessibility));
      case "screen":
        return yesNo(await run(scripts.askScreen));
      case "automation":
        await run('tell application "System Events" to count processes', "AppleScript");
        return true;
      case "files":
        // macOS has no dialog for it: only its page in System Settings.
        return checkPermission(id, options);
    }
  } catch (error) {
    // -1743: the user (or an earlier answer) said no to controlling System Events.
    if (id === "automation" && /-1743|not authori[sz]ed/i.test(String(error))) return false;
    return undefined;
  }
}

/**
 * Whether Accessibility is on for the app Varys runs in: undefined when that can't be told, e.g.
 * not on a Mac. With `ask`, macOS also shows its own dialog that leads to the switch when it is
 * off.
 */
export function hasAccessibility(
  options: { ask?: boolean } & CheckOptions = {},
): Promise<boolean | undefined> {
  return options.ask === true
    ? askPermission("accessibility", options)
    : checkPermission("accessibility", options);
}

/**
 * Told to Varys's runs on a Mac: which switch macOS's refusal means, so the user hears exactly
 * what to turn on instead of a vague "no permission".
 */
export function accessibilityRule(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== "darwin") return "";
  const app = appRunningVarys(env) ?? "the app Varys was started from";
  return [
    `If macOS refuses something, it is a switch for ${app} in System Settings > Privacy &`,
    "Security that the user turns on once. Which one, by what you saw, and its page:",
    ...macPermissions.map((p) => `- ${p.refusal}: ${p.title}, ${p.settings}`),
    "Open that page for them with `open` and tell them in one line which switch to turn on;",
    "`varys permissions` in a terminal walks them through all of them.",
  ].join("\n");
}

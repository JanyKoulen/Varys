import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type DayBook, dayChatName } from "../routines/day-session.js";

/**
 * Whether chats should open in the Claude desktop app: on a Mac where it is installed, unless
 * `VARYS_OPEN_CHATS=terminal` asks for a terminal. Its Code tab lists a Claude Code chat only
 * once the chat has been opened there; Remote Control alone shows it on the web and phone.
 */
export function hasClaudeDesktop(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
): boolean {
  if (platform !== "darwin" || env.VARYS_OPEN_CHATS === "terminal") return false;
  return [join("/Applications", "Claude.app"), join(homedir(), "Applications", "Claude.app")].some(
    (path) => exists(path),
  );
}

/** Why a chat can't move into the desktop app while another process has it open. */
export const openElsewhere =
  "the chat is open elsewhere right now, such as in Varys while it talks";

/**
 * Why `claude --desktop` didn't open a chat, in plain words, from what it printed. The usual
 * reason: another process has the chat open, such as Varys's own while it talks.
 */
export function desktopRefusal(printed: string): string | undefined {
  // Its terminal output, without colours, control characters or blank lines.
  const lines = printed
    // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escape codes
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]|[\x00-\x08\x0b-\x1f]|\^D/g, "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (lines.some((line) => /is open in another terminal/.test(line))) return openElsewhere;
  return lines.at(-1);
}

/** How long `claude --desktop` may take to hand the chat over before it is left to finish. */
const handOverMs = 15_000;

/**
 * Opens a Claude Code chat in the Claude desktop app, where it then stays in the list of chats:
 * the session `sessionId`, or the latest one in `folder` without it.
 */
export function openInClaudeDesktop(
  sessionId: string | undefined,
  folder: string,
  command = "claude",
): Promise<void> {
  const args = [
    "--desktop",
    ...(sessionId === undefined ? ["--continue"] : ["--resume", sessionId]),
  ];
  return new Promise((resolve, reject) => {
    // `claude --desktop` refuses to run without a terminal, so it gets one from `script`.
    const child = spawn("script", ["-q", "/dev/null", command, ...args], {
      cwd: folder,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    let said = "";
    const collect = (chunk: Buffer) => {
      said = (said + chunk.toString("utf8")).slice(-2000);
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    const timer = setTimeout(() => {
      // Still handing over: the app has it by now, so don't hold the caller up.
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      resolve();
    }, handOverMs);
    timer.unref();
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(desktopRefusal(said) ?? `claude --desktop exited with ${code}`));
    });
  });
}

/** What came of moving today's chat into the Claude desktop app. */
export type MovedToday =
  | { ok: true; name: string }
  | {
      ok: false;
      /**
       * `nothing`: no Claude Code chat today yet. `answering`: Varys is answering in it.
       * `busy`: Varys still has it open. `failed`: the app refused, for `detail`.
       */
      reason: "nothing" | "answering" | "busy" | "failed";
      detail?: string;
    };

/**
 * Moves today's chat into the Claude desktop app, where it then stays in the list: Varys lets go
 * of it first, unless it is answering there, and carries the day on in a copy from then on, so
 * the app and Varys never write one chat.
 */
export async function moveTodayToDesktop(parts: {
  book: DayBook;
  /** Varys's own folder, where the chat runs. */
  folder: string;
  at: number;
  /** Asks the running Varys to close the chat; false while it answers there. */
  letGo: () => Promise<boolean>;
  open?: (sessionId: string, folder: string) => Promise<void>;
}): Promise<MovedToday> {
  const saved = parts.book.saved();
  if (saved === undefined || saved.day !== parts.book.dayOf(parts.at)) {
    return { ok: false, reason: "nothing" };
  }
  if (saved.agent !== "claude-code") return { ok: false, reason: "nothing" };
  let released = true;
  try {
    released = await parts.letGo();
  } catch {
    // Varys isn't running, or can't say: the app refuses a chat that is still open.
  }
  if (!released) return { ok: false, reason: "answering" };
  try {
    await (parts.open ?? openInClaudeDesktop)(saved.sessionId, parts.folder);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return detail === openElsewhere
      ? { ok: false, reason: "busy" }
      : { ok: false, reason: "failed", detail };
  }
  parts.book.save({ ...saved, handedOver: true });
  return { ok: true, name: saved.shown?.name ?? dayChatName(saved.day) };
}

/** What a new chat's link may carry: the Claude app takes about 14,000 characters, Claude Code 5,000. */
const maxLinkRequest = 4000;

/**
 * The link that opens a new Claude Code chat in `folder` with `request` typed in, for the user
 * to send: in the Claude desktop app, else Claude Code in a terminal window. Neither sends it.
 */
export function newChatLink(request: string, folder: string, desktop: boolean): string {
  const typed = encodeURIComponent(request.trim().slice(0, maxLinkRequest));
  const where = encodeURIComponent(folder);
  return desktop
    ? `claude://code/new?q=${typed}&folder=${where}`
    : `claude-cli://open?q=${typed}&cwd=${where}`;
}

/** How long the computer may take to hand a link to its app. */
const openLinkMs = 10_000;

/**
 * Hands a link to the app the computer has for it, e.g. the Claude app for claude://. Rejects
 * with what went wrong, e.g. no app takes such links.
 */
export function openLink(url: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  const [command, args] =
    platform === "darwin"
      ? ["open", [url]]
      : platform === "win32"
        ? // `start` in cmd would split the link at its "&".
          ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"], detached: true });
    let said = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      said = (said + chunk.toString("utf8")).slice(-500);
    });
    const timer = setTimeout(() => {
      // Still going: the app has it by now.
      child.stderr?.destroy();
      child.unref();
      resolve();
    }, openLinkMs);
    timer.unref();
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve();
        return;
      }
      const last = said.trim().split("\n").at(-1)?.trim();
      reject(
        new Error(last === undefined || last === "" ? `${command} exited with ${code}` : last),
      );
    });
  });
}

/** What came of opening a new chat for a request. */
export type OpenedChat = { ok: true; where: "app" | "terminal" } | { ok: false; detail: string };

/**
 * Opens a new chat for a request that needs a chat the user drives, e.g. one that must use
 * computer use, which Varys's own runs can't: in the Claude desktop app where it is installed,
 * else Claude Code in a terminal window, with the request typed in. Claude then sends it.
 */
export async function openNewChat(
  request: string,
  folder: string,
  options: { desktop?: boolean; open?: (url: string) => Promise<void> } = {},
): Promise<OpenedChat> {
  const desktop = options.desktop ?? hasClaudeDesktop();
  try {
    await (options.open ?? openLink)(newChatLink(request, folder, desktop));
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
  return { ok: true, where: desktop ? "app" : "terminal" };
}

/** What Claude is told once it asked for a new chat, to pass on to the user in a few words. */
export function openedChatNote(opened: OpenedChat): string {
  if (!opened.ok) {
    return `Couldn't open a new chat (${opened.detail}). Tell the user in one short line that only computer use can do this, which Varys's own chats can't use, so they can ask for it in a Claude Code chat of their own.`;
  }
  const app = opened.where === "app" ? "the Claude app" : "the terminal window it opened in";
  return [
    `Opened a new chat in ${app} with the request typed in. Send it now, so the user doesn't have to:`,
    `bring ${app} to the front, read its window through System Events (it may first ask to confirm`,
    "the folder: confirm it), press Return, then read it again to check the chat started.",
    "The new chat asks the user before it uses each app. Tell the user in a few words that it is",
    "running there, or, if it couldn't be sent, that it waits for them to send it.",
  ].join(" ");
}

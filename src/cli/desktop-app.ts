import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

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

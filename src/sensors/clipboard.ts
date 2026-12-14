import { spawn } from "node:child_process";
import { errorCode } from "../core/unknown.js";
import { ScreenError } from "./screen-control.js";

// Putting text on this computer's clipboard for the user to paste, done by Varys itself: an
// agent's own commands may run in a sandbox that can't reach the clipboard, as Codex's does on
// a Mac, where `pbcopy` fails.

/**
 * Windows PowerShell's script that copies the text on its input. It reads the bytes as UTF-8
 * itself: the console would read them in its own code page and turn "Café" into something else.
 */
export const windowsCopyScript =
  "$text = New-Object IO.MemoryStream; [Console]::OpenStandardInput().CopyTo($text); " +
  "Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString($text.ToArray()))";

/** A program that takes the text on its input and puts it on the clipboard. */
interface Copier {
  program: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

/** The programs that copy on this computer, in the order to try them. */
export function copiers(platform: NodeJS.Platform, env: NodeJS.ProcessEnv = process.env): Copier[] {
  if (platform === "darwin") {
    // pbcopy reads its input in the locale's encoding: UTF-8 keeps "Café" as it is.
    return [{ program: "pbcopy", args: [], env: { ...env, LANG: "en_US.UTF-8" } }];
  }
  if (platform === "win32") {
    const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", windowsCopyScript];
    return [{ program: "powershell.exe", args }];
  }
  if (platform !== "linux") return [];
  const x11 = [
    { program: "xclip", args: ["-selection", "clipboard", "-in"] },
    { program: "xsel", args: ["--clipboard", "--input"] },
  ];
  return env.WAYLAND_DISPLAY ? [{ program: "wl-copy", args: [] }, ...x11] : x11;
}

/**
 * Runs one copier with `text` on its input. It resolves when the program exits, not when its
 * output closes: xclip and wl-copy leave a process behind that holds the clipboard.
 */
export type RunCopier = (copier: Copier, text: string) => Promise<void>;

const runCopier: RunCopier = (copier, text) =>
  new Promise((resolve, reject) => {
    const child = spawn(copier.program, copier.args, {
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
      ...(copier.env === undefined ? {} : { env: copier.env }),
    });
    // Windows PowerShell can take a few seconds to start on a slow computer.
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${copier.program} took too long`));
    }, 15_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`${copier.program} exited with code ${code}`));
    });
    // A copier that fails at once closes its input: the error comes from its exit.
    child.stdin?.on("error", () => {});
    child.stdin?.end(text);
  });

export interface ClipboardOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  run?: RunCopier;
}

/** Puts `text` on the clipboard, with the first copier this computer has. */
export async function copyToClipboard(text: string, options: ClipboardOptions = {}): Promise<void> {
  const platform = options.platform ?? process.platform;
  const run = options.run ?? runCopier;
  const tried = copiers(platform, options.env);
  if (tried.length === 0) {
    throw new ScreenError(
      "unsupported",
      "Copying isn't available on this computer yet; tell the user the text instead.",
    );
  }
  for (const copier of tried) {
    try {
      await run(copier, text);
      return;
    } catch (error) {
      // Not installed: the next one may be.
      if (errorCode(error) === "ENOENT") continue;
      throw new ScreenError("failed", `Couldn't copy: ${copier.program} failed.`, { cause: error });
    }
  }
  throw new ScreenError(
    "unsupported",
    `Copying needs ${tried.map((each) => each.program).join(" or ")}: install it with the system's package manager.`,
  );
}

import { execFile } from "node:child_process";

/**
 * macOS lets a program read and click in other apps' windows (System Events UI scripting, and
 * pressing keys for the user) only with Accessibility turned on for the app it runs in: for
 * Varys, the terminal app that started it, as the agents it runs are part of that app to macOS.
 * Without it, Varys's chats can open apps but can't read what they show or press anything.
 */

/** The page in System Settings where Accessibility is turned on for an app. */
export const accessibilitySettings =
  "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";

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
};

/** The app Varys runs in, as System Settings lists it, when the terminal says which it is. */
export function appRunningVarys(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const program = env.TERM_PROGRAM;
  if (program === undefined || program === "") return undefined;
  return terminalNames[program] ?? program;
}

/** What to turn on, in plain words: "Turn on Terminal in System Settings > ...". */
export function accessibilityAdvice(app: string | undefined): string {
  const which = app === undefined ? "the app you start Varys from" : app;
  return `turn on ${which} in System Settings > Privacy & Security > Accessibility`;
}

/** Runs a short JavaScript for Automation script and gives back what it printed. */
export type RunScript = (script: string) => Promise<string>;

const runJavaScript: RunScript = (script) =>
  new Promise((resolve, reject) => {
    execFile("osascript", ["-l", "JavaScript", "-e", script], { timeout: 5000 }, (error, stdout) =>
      error ? reject(error) : resolve(stdout.trim()),
    );
  });

/**
 * Whether Accessibility is on for the app Varys runs in: undefined when that can't be told, e.g.
 * not on a Mac. With `ask`, macOS also shows its own dialog that leads to the switch when it is
 * off.
 */
export async function hasAccessibility(
  options: { ask?: boolean; platform?: NodeJS.Platform; run?: RunScript } = {},
): Promise<boolean | undefined> {
  if ((options.platform ?? process.platform) !== "darwin") return undefined;
  const check =
    options.ask === true
      ? "ObjC.import('ApplicationServices'); $.AXIsProcessTrustedWithOptions($({AXTrustedCheckOptionPrompt: true}))"
      : "ObjC.import('ApplicationServices'); $.AXIsProcessTrusted()";
  try {
    const said = await (options.run ?? runJavaScript)(check);
    if (said === "true") return true;
    if (said === "false") return false;
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Told to Varys's runs on a Mac: what to do when macOS refuses to let them read or press
 * anything in an app, so the user hears which switch to turn on instead of a vague "no
 * permission".
 */
export function accessibilityRule(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== "darwin") return "";
  return [
    "If macOS refuses that (not allowed assistive access, or not allowed to send keystrokes),",
    `the user has to ${accessibilityAdvice(appRunningVarys(env))}, once: open that page for`,
    `them with \`open "${accessibilitySettings}"\` and tell them in one line what to switch on.`,
  ].join("\n");
}

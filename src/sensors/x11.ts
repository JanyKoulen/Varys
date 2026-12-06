// What a Linux desktop's own tools say about its screen, shared by reading it (screen.ts) and
// acting on it (linux-screen.ts): which kind of desktop it is, the window in front as xprop
// names it, and whether what is on the clipboard is a password manager's.

/**
 * The desktop a Linux session shows. A Wayland desktop also sets DISPLAY for its older X apps
 * (XWayland), where X's tools see only those apps, so Wayland is told first.
 */
export function linuxDisplay(
  env: Readonly<Record<string, string | undefined>>,
): "x11" | "wayland" | undefined {
  if ((env.WAYLAND_DISPLAY ?? "") !== "") return "wayland";
  if ((env.DISPLAY ?? "") !== "") return "x11";
  return undefined;
}

/** Runs a command and resolves with what it printed, or undefined when it failed. */
export type TryRun = (command: string, args: readonly string[]) => Promise<string | undefined>;

/** The window in front, from `xprop -root _NET_ACTIVE_WINDOW`; undefined when there is none. */
export function parseActiveWindow(text: string): string | undefined {
  const match = /#\s*(0x[0-9a-f]+)/i.exec(text);
  return match === null || Number(match[1]) === 0 ? undefined : match[1];
}

/** The app's name from xprop's `WM_CLASS` line: its second string, the class. */
export function parseWindowClass(text: string): string | undefined {
  const line = text.split("\n").find((each) => each.startsWith("WM_CLASS")) ?? "";
  const names = [...line.matchAll(/"([^"]*)"/g)].map((match) => match[1]);
  return names[1] || names[0] || undefined;
}

/** The window's title from `xprop -id <window> _NET_WM_NAME WM_NAME`, the UTF-8 one first. */
export function parseWindowName(text: string): string | undefined {
  for (const property of ["_NET_WM_NAME", "WM_NAME"]) {
    const match = new RegExp(`^${property}\\([^)]*\\) = "((?:[^"\\\\]|\\\\.)*)"`, "m").exec(text);
    if (match?.[1] !== undefined) return match[1].replace(/\\(.)/g, "$1");
  }
  return undefined;
}

/** The window in front on X11: its app, by its class, and its title. */
export async function frontWindow(
  run: TryRun,
): Promise<{ app?: string; title?: string } | undefined> {
  const root = await run("xprop", ["-root", "_NET_ACTIVE_WINDOW"]);
  const id = root === undefined ? undefined : parseActiveWindow(root);
  if (id === undefined) return undefined;
  const printed = await run("xprop", ["-id", id, "WM_CLASS", "_NET_WM_NAME", "WM_NAME"]);
  if (printed === undefined) return undefined;
  return { app: parseWindowClass(printed), title: parseWindowName(printed) };
}

/** Clipboard types that mark a password manager's copy on X11: KDE's hint, which they set. */
const hiddenClipboardTypes: readonly string[] = ["x-kde-passwordManagerHint"];

/**
 * Whether the clipboard holds something never to read, from its types one a line, as
 * `xclip -o -selection clipboard -t TARGETS` prints them.
 */
export function clipboardHidden(targets: string | undefined): boolean {
  return (targets ?? "").split("\n").some((type) => hiddenClipboardTypes.includes(type.trim()));
}

import { CONSOLE_KEY_PARAM, CONSOLE_KEY_PATTERN } from "../protocol";

/** Where the page keeps the key: storage of its own, which browsers keep apart for each port. */
const STORAGE_KEY = "varys-console-key";

function stored(): string | undefined {
  try {
    return localStorage.getItem(STORAGE_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * The console's key: from the link Varys printed, which it then drops from the address bar, or
 * from an earlier visit. Undefined when the page was opened without the link.
 */
export function takeConsoleKey(): string | undefined {
  const url = new URL(location.href);
  const given = url.searchParams.get(CONSOLE_KEY_PARAM);
  if (given === null) return stored();
  url.searchParams.delete(CONSOLE_KEY_PARAM);
  history.replaceState(history.state, "", `${url.pathname}${url.search}${url.hash}`);
  if (!CONSOLE_KEY_PATTERN.test(given)) return stored();
  try {
    localStorage.setItem(STORAGE_KEY, given);
  } catch {
    // Kept for this tab only; the link opens it again.
  }
  return given;
}

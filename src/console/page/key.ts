import { keyInQuery } from "../protocol";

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
  const found = keyInQuery(location.search);
  if (found === undefined) return stored();
  history.replaceState(history.state, "", `${location.pathname}${found.rest}${location.hash}`);
  if (found.key === undefined) return stored();
  try {
    localStorage.setItem(STORAGE_KEY, found.key);
  } catch {
    // Kept for this tab only; the link opens it again.
  }
  return found.key;
}

// A phone keeps the ways it can reach the computer: by its name and by each of its addresses,
// as the computer tells it each time it connects. When the one the page is on stops working
// (the computer was renamed, or got another address), the page tries the others, and moves to
// the first that answers with Varys's certificate, taking its device token along, so the phone
// stays paired. The way AirPods stay paired whatever the phone is called.

const ORIGINS_KEY = "varys-origins";
/** What the page fetches to see the computer answers there, as stable-name.ts does. */
const WHERE_PATH = "/where";
const ORIGIN = /^https:\/\/[A-Za-z0-9.:[\]-]+$/;
/** The device token handed to the page in the address when it moves to another way. */
const HANDED = /^#hello=([A-Za-z0-9_-]{43})$/;

/** The part of `localStorage` kept ways need. */
interface Store {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Keeps the ways the computer told this page about. */
export function keepOrigins(store: Store, origins: readonly string[]): void {
  try {
    store.setItem(ORIGINS_KEY, JSON.stringify(origins.filter((each) => ORIGIN.test(each))));
  } catch {
    // Private browsing may refuse; the page then stays where it is.
  }
}

/** The ways kept, the newest the computer told. */
export function keptOrigins(store: Store): string[] {
  try {
    const kept: unknown = JSON.parse(store.getItem(ORIGINS_KEY) ?? "[]");
    return Array.isArray(kept)
      ? kept.filter((each): each is string => typeof each === "string" && ORIGIN.test(each))
      : [];
  } catch {
    return [];
  }
}

/** The part of the browser's fetch the check uses. */
export type ProbeFetch = (
  input: string,
  init: { mode: "no-cors"; cache: "no-store"; credentials: "omit"; signal: AbortSignal },
) => Promise<unknown>;

/**
 * The first of the other ways that answers, with a certificate this phone trusts, as only
 * Varys's own is for a local name or address. Undefined when none does.
 */
export async function anotherWay(options: {
  origins: readonly string[];
  /** The page's own origin, which stopped working. */
  here: string;
  fetch: ProbeFetch;
  timeoutMs?: number;
}): Promise<string | undefined> {
  for (const origin of options.origins) {
    if (origin === options.here) continue;
    try {
      await options.fetch(`${origin}${WHERE_PATH}`, {
        mode: "no-cors",
        cache: "no-store",
        credentials: "omit",
        signal: AbortSignal.timeout(options.timeoutMs ?? 2_500),
      });
      return origin;
    } catch {
      // Not this way.
    }
  }
  return undefined;
}

/** Where the page goes on another way, with its device token in the address's fragment. */
export function movedAddress(origin: string, deviceToken: string): string {
  return `${origin}/sensor/#hello=${deviceToken}`;
}

/**
 * The device token another way of the page handed over in the address, taken out of the
 * address bar at once. Undefined when there is none.
 */
export function takeHandedToken(
  location: { hash: string; pathname: string; search: string },
  history: { replaceState(data: null, unused: string, url: string): void },
): string | undefined {
  const match = HANDED.exec(location.hash);
  if (match === null) return undefined;
  history.replaceState(null, "", location.pathname + location.search);
  return match[1];
}

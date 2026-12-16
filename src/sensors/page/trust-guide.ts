/** Where the phone downloads Varys's certificate authority (the server's AUTHORITY_PATH). */
export const CERTIFICATE_PATH = "/varys.crt";

export type PhoneKind = "iphone" | "iphone-other-browser" | "android" | "other";

/**
 * What kind of phone this is, as far as installing a certificate goes. iPadOS says it is a Mac,
 * but a Mac has no touch screen. On an iPhone only Safari can download a profile.
 */
export function phoneKind(userAgent: string, maxTouchPoints = 0): PhoneKind {
  const apple =
    /iPhone|iPad|iPod/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1);
  if (apple) return /CriOS|FxiOS|EdgiOS|OPiOS/.test(userAgent) ? "iphone-other-browser" : "iphone";
  if (/Android/.test(userAgent)) return "android";
  return "other";
}

/**
 * The steps that make this phone trust Varys's certificate, in the order the phone shows them
 * and in the words its Settings use. Apple and Google allow no shortcut: a web page can only
 * offer the file.
 */
export function guideSteps(kind: PhoneKind, authority = "Varys"): string[] {
  switch (kind) {
    case "iphone":
      return [
        "Tap Get certificate, then Allow, then Close.",
        ...iphoneSettingsSteps(authority),
        "Come back here and tap Done.",
      ];
    case "iphone-other-browser":
      return [
        "Open this page in Safari: only Safari can install the certificate.",
        "Tap Get certificate there, then Allow, then Close.",
        ...iphoneSettingsSteps(authority),
      ];
    case "android":
      return [
        "Tap Get certificate. Chrome saves Varys.crt; if the phone says it can't install it here, tap Close.",
        "Open Settings and search for CA certificate. Tap it, then Install anyway, unlock the phone, and pick Varys.crt.",
        "Come back here and tap Done.",
      ];
    default:
      return [
        "Tap Get certificate.",
        `Add it to this device's trusted certificate authorities, for websites, as “${authority}”.`,
        "Come back here and tap Done.",
      ];
  }
}

/** What an iPhone asks for in Settings once the profile is downloaded. */
function iphoneSettingsSteps(authority: string): string[] {
  return [
    "Open Settings and tap Profile Downloaded, near the top above Airplane Mode. Not there? It's in General › VPN & Device Management.",
    "Tap Install, enter your passcode, tap Install twice more, then Done.",
    `Go to General › About › Certificate Trust Settings, at the bottom. Turn on “${authority}” and tap Continue.`,
  ];
}

/**
 * Said when the phone can't reach the computer by its name, so it pairs by address. Some Wi-Fi
 * networks don't pass the name lookup (Bonjour) between devices, which a web page can't tell
 * from a certificate the phone doesn't trust yet. Pairing by address works the same, until the
 * computer's address changes.
 */
export const BY_ADDRESS_NOTE =
  "This phone can't reach your computer by its name on this network, so it pairs by address. Give this phone a name so you can recognize it in the console.";

const GUIDED_KEY = "varys.trustGuided";

/** The part of the browser's storage this needs. */
type PageStorage = Pick<Storage, "getItem" | "setItem">;

/** Remembers that this phone went through the steps, so a later pairing doesn't ask again. */
export function rememberGuided(storage: PageStorage): void {
  try {
    storage.setItem(GUIDED_KEY, "1");
  } catch {
    // Private browsing may refuse; the steps then show again next time.
  }
}

/** Whether this phone already went through the steps on this address. */
export function wasGuided(storage: PageStorage): boolean {
  try {
    return storage.getItem(GUIDED_KEY) === "1";
  } catch {
    return false;
  }
}

/** Where the page asks the computer about itself (the server's WHERE_PATH). */
const WHERE_PATH = "/where";

/**
 * Whether this phone trusts Varys's certificate at `origin`, the computer's HTTPS address: a
 * request there succeeds only then. Asked from the page on plain HTTP, where the pairing link
 * opens, so no warning the user went past can vouch for the address instead.
 */
export async function trustsCertificate(
  origin: string,
  fetcher: (
    input: string,
    init: { mode: "no-cors"; cache: "no-store"; credentials: "omit"; signal: AbortSignal },
  ) => Promise<unknown>,
  timeoutMs = 2_500,
): Promise<boolean> {
  try {
    await fetcher(`${origin}${WHERE_PATH}`, {
      mode: "no-cors",
      cache: "no-store",
      credentials: "omit",
      signal: AbortSignal.timeout(timeoutMs),
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Ends the pairing link the page on plain HTTP moves to, after it has shown the steps or found
 * them done: the page on HTTPS doesn't show them again.
 */
export const GUIDED_MARK = "&guided";

/** Said when Done finds that the phone doesn't trust the certificate yet. */
export function notTrustedYet(kind: PhoneKind): string {
  return kind === "iphone" || kind === "iphone-other-browser"
    ? "This phone doesn't trust Varys yet. Check that the switch in Certificate Trust Settings is on, then tap Done again."
    : "This phone doesn't trust Varys yet. Check the steps above, then tap Done again.";
}

/** The part of fetch this needs, as stable-name.ts's PageFetch. */
type AskComputer = (
  input: string,
  init: { cache: "no-store" },
) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

/** The name Varys's certificate shows on the phone, e.g. "Varys on Anns-Mac"; undefined if unknown. */
export async function authorityName(fetcher: AskComputer): Promise<string | undefined> {
  try {
    const response = await fetcher(WHERE_PATH, { cache: "no-store" });
    const body: unknown = response.ok ? await response.json() : undefined;
    const name =
      typeof body === "object" && body !== null && "authority" in body ? body.authority : undefined;
    return typeof name === "string" && name.length <= 64 ? name : undefined;
  } catch {
    return undefined;
  }
}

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
 * What the page says when Done finds the phone doesn't reach Varys by name with a trusted
 * certificate yet. A tab that tried before the certificate was trusted can keep failing after,
 * while a new tab succeeds, so that is the way out once the steps are done.
 */
export function untrustedHint(kind: PhoneKind): string {
  const check =
    kind === "iphone" || kind === "iphone-other-browser"
      ? "Check that the switch in Certificate Trust Settings is on. If it is,"
      : "Check the steps above. If they're done,";
  return `${check} close this tab and scan the QR code again, or tap Skip to pair without it.`;
}

/** Where the page asks the computer about itself (the server's WHERE_PATH). */
const WHERE_PATH = "/where";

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

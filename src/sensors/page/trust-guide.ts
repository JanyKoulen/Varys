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
 * The steps that make this phone trust Varys's certificate, in the words its Settings use.
 * Apple and Google allow no shortcut: a web page can only offer the file.
 */
export function guideSteps(kind: PhoneKind, authority = "Varys"): string[] {
  switch (kind) {
    case "iphone":
      return [
        "Tap Get certificate, then Allow.",
        "Open Settings, tap Profile Downloaded, then Install.",
        `In Settings › General › About › Certificate Trust Settings, turn on “${authority}”.`,
        "Come back here and tap Done.",
      ];
    case "iphone-other-browser":
      return [
        "Open this page in Safari: only Safari can install the certificate.",
        "Tap Get certificate there, then Allow.",
        "Open Settings, tap Profile Downloaded, then Install.",
        `In Settings › General › About › Certificate Trust Settings, turn on “${authority}”.`,
      ];
    case "android":
      return [
        "Tap Get certificate; Chrome saves Varys.crt.",
        "Open Settings, search for CA certificate, tap Install anyway, and pick Varys.crt.",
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

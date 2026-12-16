import { describe, expect, it } from "vitest";
import type { PageFetch } from "../../src/sensors/page/stable-name.js";
import {
  authorityName,
  CERTIFICATE_PATH,
  guideSteps,
  phoneKind,
  untrustedHint,
} from "../../src/sensors/page/trust-guide.js";
import { AUTHORITY_PATH } from "../../src/server/https-server.js";

const SAFARI =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const CHROME_IOS =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0 Mobile/15E148 Safari/604.1";
const IPAD =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15";
const ANDROID =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36";

describe("guiding a phone to trust Varys's certificate", () => {
  it("downloads the certificate where the server serves it", () => {
    expect(CERTIFICATE_PATH).toBe(AUTHORITY_PATH);
  });

  it("tells iPhones, iPads, other iPhone browsers and Android apart", () => {
    expect(phoneKind(SAFARI, 5)).toBe("iphone");
    expect(phoneKind(IPAD, 5)).toBe("iphone");
    expect(phoneKind(IPAD, 0)).toBe("other");
    expect(phoneKind(CHROME_IOS, 5)).toBe("iphone-other-browser");
    expect(phoneKind(ANDROID, 5)).toBe("android");
  });

  it("walks an iPhone through Settings in the order it shows each screen", () => {
    const steps = guideSteps("iphone", "Varys on Anns-Mac");
    const at = (words: string) => steps.findIndex((step) => step.includes(words));
    expect(at("Get certificate")).toBe(0);
    expect(at("Profile Downloaded")).toBeGreaterThan(at("Get certificate"));
    expect(at("VPN & Device Management")).toBe(at("Profile Downloaded"));
    expect(at("passcode")).toBeGreaterThan(at("Profile Downloaded"));
    expect(at("Certificate Trust Settings")).toBeGreaterThan(at("passcode"));
    expect(steps[at("Certificate Trust Settings")]).toContain("Turn on “Varys on Anns-Mac”");
    expect(steps.at(-1)).toContain("tap Done");
  });

  it("sends another iPhone browser to Safari, which alone installs profiles", () => {
    expect(guideSteps("iphone-other-browser")[0]).toContain("Safari");
  });

  it("gives Android its Settings search", () => {
    expect(guideSteps("android").join("\n")).toContain("CA certificate");
  });

  it("names the switch to check on an iPhone, and a new tab as the way out", () => {
    expect(untrustedHint("iphone")).toContain("Certificate Trust Settings");
    expect(untrustedHint("android")).not.toContain("Certificate Trust Settings");
    for (const kind of ["iphone", "android", "other"] as const) {
      expect(untrustedHint(kind)).toContain("close this tab and scan the QR code again");
    }
  });

  it("asks the computer for the certificate's name", async () => {
    const answer =
      (body: unknown): PageFetch =>
      async () =>
        new Response(JSON.stringify(body));
    expect(await authorityName(answer({ authority: "Varys on Anns-Mac" }))).toBe(
      "Varys on Anns-Mac",
    );
    expect(await authorityName(answer({}))).toBeUndefined();
    expect(await authorityName(answer({ authority: "x".repeat(65) }))).toBeUndefined();
    expect(
      await authorityName(async () => {
        throw new TypeError("offline");
      }),
    ).toBeUndefined();
  });
});

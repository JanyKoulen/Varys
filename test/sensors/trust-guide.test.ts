import { describe, expect, it } from "vitest";
import type { PageFetch } from "../../src/sensors/page/stable-name.js";
import {
  authorityName,
  CERTIFICATE_PATH,
  guideSteps,
  phoneKind,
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

  it("gives an iPhone Apple's three steps, with the certificate's name to turn on", () => {
    const steps = guideSteps("iphone", "Varys on Anns-Mac");
    expect(steps.join("\n")).toContain("Profile Downloaded");
    expect(steps.join("\n")).toContain("Certificate Trust Settings, turn on “Varys on Anns-Mac”");
  });

  it("sends another iPhone browser to Safari, which alone installs profiles", () => {
    expect(guideSteps("iphone-other-browser")[0]).toContain("Safari");
  });

  it("gives Android its Settings search", () => {
    expect(guideSteps("android").join("\n")).toContain("CA certificate");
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

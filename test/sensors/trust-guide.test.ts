import { describe, expect, it } from "vitest";
import type { PageFetch } from "../../src/sensors/page/stable-name.js";
import {
  authorityName,
  CERTIFICATE_PATH,
  guideSteps,
  notTrustedYet,
  phoneKind,
  rememberGuided,
  trustsCertificate,
  wasGuided,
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

  it("trusts the certificate only when the https address answers", async () => {
    const asked: string[] = [];
    const answering = async (input: string) => {
      asked.push(input);
      return new Response("{}");
    };
    expect(await trustsCertificate("https://192.168.1.50:8443", answering)).toBe(true);
    expect(asked).toEqual(["https://192.168.1.50:8443/where"]);
    const refusing = async () => {
      throw new TypeError("Load failed");
    };
    expect(await trustsCertificate("https://192.168.1.50:8443", refusing)).toBe(false);
    const hanging = (_input: string, init: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason));
      });
    expect(await trustsCertificate("https://192.168.1.50:8443", hanging, 10)).toBe(false);
  });

  it("names the switch to check when an iPhone doesn't trust Varys yet", () => {
    expect(notTrustedYet("iphone")).toContain("Certificate Trust Settings");
    expect(notTrustedYet("android")).toContain("Check the steps above");
  });

  it("remembers that this phone went through the steps", () => {
    const kept = new Map<string, string>();
    const storage = {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
    };
    expect(wasGuided(storage)).toBe(false);
    rememberGuided(storage);
    expect(wasGuided(storage)).toBe(true);
  });

  it("still answers when the browser refuses its storage", () => {
    const refusing = {
      getItem: (): string | null => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    };
    expect(() => rememberGuided(refusing)).not.toThrow();
    expect(wasGuided(refusing)).toBe(false);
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

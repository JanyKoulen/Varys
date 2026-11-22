import { describe, expect, it } from "vitest";
import {
  describeServiceKeySource,
  findServiceKey,
  isPlaceholderKey,
  placeholderWarning,
  readServiceKey,
  withoutEmptyKey,
} from "../../src/setup/service-key.js";
import { openaiKey } from "../../src/voice/openai-http.js";
import { elevenlabsKey } from "../../src/voice/text-to-speech/elevenlabs.js";

describe("readServiceKey", () => {
  it("prefers config.json over the environment, like the voice module", () => {
    expect(
      readServiceKey({ openai: { apiKey: " sk-from-config " } }, openaiKey, {
        OPENAI_API_KEY: "sk-env",
      }),
    ).toEqual({ value: "sk-from-config", source: "config" });
    expect(readServiceKey({}, openaiKey, { OPENAI_API_KEY: "sk-env" })).toEqual({
      value: "sk-env",
      source: "env",
    });
    expect(findServiceKey({}, elevenlabsKey, { ELEVENLABS_API_KEY: "el" })).toBe("env");
  });

  it("ignores empty values", () => {
    expect(
      readServiceKey({ openai: { apiKey: "  " } }, openaiKey, { OPENAI_API_KEY: "" }),
    ).toBeUndefined();
    expect(readServiceKey(null, openaiKey, {})).toBeUndefined();
    expect(findServiceKey({ elevenlabs: { apiKey: 3 } }, elevenlabsKey, {})).toBeUndefined();
  });

  it("names the source without the key", () => {
    expect(describeServiceKeySource(openaiKey, "env")).toBe(
      "the OPENAI_API_KEY environment variable",
    );
    expect(describeServiceKeySource(openaiKey, "config")).toBe(
      '"openai.apiKey" in ~/.varys/config.json',
    );
    expect(describeServiceKeySource(elevenlabsKey, "config")).toBe(
      '"elevenlabs.apiKey" in ~/.varys/config.json',
    );
    const warning = placeholderWarning(openaiKey, "env");
    expect(warning).toContain("The OpenAI key in the OPENAI_API_KEY environment variable");
    expect(warning).toContain("https://platform.openai.com/api-keys");
    expect(placeholderWarning(elevenlabsKey, "config")).toContain(elevenlabsKey.page);
  });
});

describe("withoutEmptyKey", () => {
  it("drops only an empty key so the voice module accepts the config", () => {
    expect(withoutEmptyKey({ openai: { apiKey: "", org: "x" }, voice: {} }, "openai")).toEqual({
      openai: { org: "x" },
      voice: {},
    });
    const withKey = { openai: { apiKey: "sk-real" } };
    expect(withoutEmptyKey(withKey, "openai")).toBe(withKey);
    expect(withoutEmptyKey({}, "openai")).toEqual({});
  });
});

describe("isPlaceholderKey", () => {
  it.each([
    "sk-...",
    "sk-…",
    "sk-",
    "sk-xxx",
    "SK-XXXXXXXX",
    "your-key",
    "YOUR_OPENAI_API_KEY",
    "<key>",
    "sk-proj-...abc",
    "replace-me",
    "sk-example",
  ])("flags %j", (key) => {
    expect(isPlaceholderKey(key)).toBe(true);
  });

  it.each(["sk-proj-Ab3dE9fGh2Jk4Lm6Np8Qr0St", "sk-svcacct-xYz_123-abcDEF", "sk-1234567890abcdef"])(
    "accepts %j",
    (key) => {
      expect(isPlaceholderKey(key)).toBe(false);
    },
  );
});

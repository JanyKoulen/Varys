import { describe, expect, it } from "vitest";
import {
  describeKeySource,
  findOpenAIKey,
  isPlaceholderKey,
  placeholderWarning,
  withoutEmptyKey,
} from "../../src/setup/openai-key.js";

describe("findOpenAIKey", () => {
  it("prefers config.json over the environment, like the voice module", () => {
    expect(
      findOpenAIKey({ openai: { apiKey: " sk-from-config " } }, { OPENAI_API_KEY: "sk-env" }),
    ).toEqual({
      key: "sk-from-config",
      source: "config",
      placeholder: false,
    });
    expect(findOpenAIKey({}, { OPENAI_API_KEY: "sk-env" })).toMatchObject({ source: "env" });
  });

  it("ignores empty values", () => {
    expect(findOpenAIKey({ openai: { apiKey: "  " } }, { OPENAI_API_KEY: "" })).toBeUndefined();
    expect(findOpenAIKey(null, {})).toBeUndefined();
  });

  it("names the source without the key", () => {
    expect(describeKeySource("env")).toBe("the OPENAI_API_KEY environment variable");
    expect(describeKeySource("config")).toBe('"openai.apiKey" in ~/.varys/config.json');
    const found = findOpenAIKey({}, { OPENAI_API_KEY: "sk-..." });
    expect(found && placeholderWarning(found)).not.toContain("sk-...");
  });
});

describe("withoutEmptyKey", () => {
  it("drops only an empty key so the voice module accepts the config", () => {
    expect(withoutEmptyKey({ openai: { apiKey: "", org: "x" }, voice: {} })).toEqual({
      openai: { org: "x" },
      voice: {},
    });
    const withKey = { openai: { apiKey: "sk-real" } };
    expect(withoutEmptyKey(withKey)).toBe(withKey);
    expect(withoutEmptyKey({})).toEqual({});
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

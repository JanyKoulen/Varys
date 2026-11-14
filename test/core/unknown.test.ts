import { describe, expect, it } from "vitest";
import { errorCode, errorMessage, isRecord, recordOrEmpty } from "../../src/core/unknown.js";

describe("isRecord", () => {
  it("is true only for JSON objects", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord({ apiKey: "" })).toBe(true);
    for (const value of [null, undefined, [], [{}], "x", 0, true]) {
      expect(isRecord(value)).toBe(false);
    }
  });
});

describe("recordOrEmpty", () => {
  it("keeps an object and turns anything else into an empty one", () => {
    const section = { provider: "openai" };
    expect(recordOrEmpty(section)).toBe(section);
    expect(recordOrEmpty(undefined)).toEqual({});
    expect(recordOrEmpty(["openai"])).toEqual({});
    expect(recordOrEmpty("openai")).toEqual({});
  });
});

describe("errorMessage", () => {
  it("reads an Error's message and words anything else thrown", () => {
    expect(errorMessage(new TypeError("bad input"))).toBe("bad input");
    expect(errorMessage("plain words")).toBe("plain words");
    expect(errorMessage(42)).toBe("42");
    expect(errorMessage(undefined)).toBe("undefined");
  });
});

describe("errorCode", () => {
  it("reads the code of a Node system error", () => {
    const error = Object.assign(new Error("no such file"), { code: "ENOENT" });
    expect(errorCode(error)).toBe("ENOENT");
  });

  it("is undefined for anything without a string code", () => {
    expect(errorCode(new Error("plain"))).toBeUndefined();
    expect(errorCode(Object.assign(new Error("odd"), { code: 2 }))).toBeUndefined();
    expect(errorCode(null)).toBeUndefined();
    expect(errorCode("ENOENT")).toBeUndefined();
  });
});

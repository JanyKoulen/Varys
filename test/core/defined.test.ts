import { describe, expect, it } from "vitest";
import { defined } from "../../src/core/defined.js";

describe("defined", () => {
  it("leaves out undefined properties and keeps the rest in order", () => {
    const note: string | undefined = undefined;
    const kept = defined({ name: "a", note, count: 0, empty: "", none: null });
    expect(kept).toStrictEqual({ name: "a", count: 0, empty: "", none: null });
    expect(Object.keys(kept)).toEqual(["name", "count", "empty", "none"]);
  });

  it("makes an empty object of nothing set", () => {
    expect(defined({ a: undefined, b: undefined })).toStrictEqual({});
  });
});

import { describe, expect, it } from "vitest";
import { keyInQuery } from "../../src/console/protocol.js";

const key = "aaaaaaaaaaaaaaaaaaaaaa";

describe("keyInQuery", () => {
  it("reads the key of the link Varys prints", () => {
    expect(keyInQuery(`?key=${key}`)).toEqual({ key, rest: "" });
  });

  it("reads it when the link was copied out of a terminal box, its lines and spaces with it", () => {
    expect(keyInQuery(`?%20|%20|%20key=${key}`)).toEqual({ key, rest: "" });
    expect(keyInQuery(`?%20%E2%94%82%20%E2%94%82%20key=${key}`)).toEqual({ key, rest: "" });
  });

  it("reads it when the box's lines fell in the middle of it", () => {
    expect(keyInQuery(`?ke%20|%20|%20y=aaaaaaaaaaa%20|%0A|%20aaaaaaaaaaa`)).toEqual({
      key,
      rest: "",
    });
  });

  it("keeps the rest of the query", () => {
    expect(keyInQuery(`?a=1&key=${key}`)).toEqual({ key, rest: "?a=1" });
  });

  it("has no key when the link had none, and none that isn't a console key", () => {
    expect(keyInQuery("")).toBeUndefined();
    expect(keyInQuery("?a=1")).toBeUndefined();
    expect(keyInQuery("?key=short")).toEqual({ key: undefined, rest: "" });
  });
});

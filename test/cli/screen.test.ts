import { describe, expect, it } from "vitest";
import { screenStep } from "../../src/cli/commands/screen.js";

describe("varys screen", () => {
  it("reads one step from the words typed", () => {
    expect(screenStep(["list"])).toEqual({ list: true });
    expect(screenStep(["press", "Send", "Later"])).toEqual({ press: "Send Later" });
    expect(screenStep(["press", "4"])).toEqual({ press: 4 });
    expect(screenStep(["scroll", "down"])).toMatchObject({ scroll: "down" });
    expect(screenStep(["scroll", "up", "2.5"])).toMatchObject({ scroll: "up", pages: 2.5 });
    expect(screenStep(["keys", "cmd+l"], 3)).toMatchObject({ keys: "cmd+l", repeat: 3 });
    expect(screenStep(["type", "hello", "there"])).toEqual({ type: "hello there" });
    expect(screenStep(["app", "Notes"])).toEqual({ app: "Notes" });
    expect(screenStep(["open", "https://example.com"])).toEqual({ open: "https://example.com" });
    expect(screenStep(["copy", "Choosin'", "Texas"])).toEqual({ copy: "Choosin' Texas" });
    expect(screenStep(["wait", "1.5"])).toEqual({ wait: 1.5 });
  });

  it("refuses words left over, or missing", () => {
    expect(screenStep([])).toBeUndefined();
    expect(screenStep(["dance"])).toBeUndefined();
    expect(screenStep(["list", "all"])).toBeUndefined();
    expect(screenStep(["press"])).toBeUndefined();
    expect(screenStep(["scroll", "down", "foo"])).toBeUndefined();
    expect(screenStep(["scroll", "down", "2", "more"])).toBeUndefined();
    expect(screenStep(["scroll", "sideways"])).toBeUndefined();
    expect(screenStep(["wait", "2", "s"])).toBeUndefined();
    expect(screenStep(["wait", "soon"])).toBeUndefined();
    expect(screenStep(["keys", "cmd+l"], Number("x"))).toBeUndefined();
    expect(screenStep(["type", "a"], 2)).toBeUndefined();
  });
});

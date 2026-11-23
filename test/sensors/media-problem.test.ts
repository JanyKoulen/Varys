import { describe, expect, it } from "vitest";
import { mediaProblem } from "../../src/sensors/page/media-problem.js";

const failed = (name: string) => new DOMException("the browser's own words", name);

describe("why the camera or microphone didn't start", () => {
  it("says what to do for each way the browser refuses", () => {
    expect(mediaProblem(failed("NotAllowedError"), true)).toContain("site settings");
    expect(mediaProblem(failed("NotFoundError"), true)).toContain("found no camera or microphone");
    expect(mediaProblem(failed("NotReadableError"), true)).toContain("another app or tab");
    expect(mediaProblem(failed("AbortError"), true)).toContain("another app or tab");
    expect(mediaProblem(failed("OverconstrainedError"), true)).toContain("Pick another one");
  });

  it("points to the secure link when the page isn't secure, whatever the browser said", () => {
    const missing = new TypeError("Cannot read properties of undefined (reading 'getUserMedia')");
    expect(mediaProblem(missing, false)).toContain("only a secure page");
    expect(mediaProblem(failed("SecurityError"), true)).toContain("only a secure page");
  });

  it("keeps the browser's words for anything else", () => {
    expect(mediaProblem(new Error("something new"), true)).toBe(
      "Could not start the camera or microphone: something new",
    );
  });
});

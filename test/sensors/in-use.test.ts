import { describe, expect, it } from "vitest";
import { tellWhenInUse } from "../../src/sensors/page/in-use.js";

describe("the phone page in use", () => {
  it("tells Varys when it is touched, at most every few seconds, until stopped", () => {
    const page = new EventTarget();
    let time = 0;
    let told = 0;
    const stop = tellWhenInUse(
      page,
      () => (told += 1),
      () => time,
    );
    page.dispatchEvent(new Event("pointerdown"));
    page.dispatchEvent(new Event("keydown"));
    expect(told).toBe(1);
    time += 5000;
    page.dispatchEvent(new Event("keydown"));
    expect(told).toBe(2);
    stop();
    time += 5000;
    page.dispatchEvent(new Event("pointerdown"));
    expect(told).toBe(2);
  });
});

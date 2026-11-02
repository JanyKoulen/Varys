import { describe, expect, it } from "vitest";
import { CALL_SAMPLE_RATE, createMixer, DUCKED_GAIN } from "../../src/sensors/call-audio.js";

const level = (frame: Int16Array) => frame[frame.length - 1] ?? 0;

function speaking(seconds: number) {
  let time = 0;
  const mixer = createMixer({ now: () => time, playoutMs: 0 });
  const stream = mixer.open();
  stream.push({
    samples: new Int16Array(CALL_SAMPLE_RATE * seconds).fill(10_000),
    sampleRate: CALL_SAMPLE_RATE,
    channels: 1,
  });
  stream.end();
  const frames = (count: number) => {
    let last: Int16Array = new Int16Array();
    for (let i = 0; i < count; i++) {
      last = mixer.nextFrame();
      time += 20;
    }
    return last;
  };
  return { mixer, frames };
}

describe("turning Varys down while the user talks over it", () => {
  it("gets quieter at once and comes back gently", () => {
    const { mixer, frames } = speaking(3);
    expect(level(frames(1))).toBe(10_000);

    mixer.duck(true);
    // Down within 100 ms.
    expect(level(frames(5))).toBe(Math.round(10_000 * DUCKED_GAIN));

    mixer.duck(false);
    // Not all at once...
    const back = level(frames(5));
    expect(back).toBeGreaterThan(Math.round(10_000 * DUCKED_GAIN));
    expect(back).toBeLessThan(10_000);
    // ...but fully within a third of a second.
    expect(level(frames(15))).toBe(10_000);
  });

  it("says what comes after a pause at full volume", () => {
    const { mixer, frames } = speaking(0.2);
    frames(1);
    mixer.duck(true);
    frames(10);
    // Nothing plays for over a second: the next words aren't turned down.
    frames(60);
    const next = mixer.open();
    next.push({
      samples: new Int16Array(CALL_SAMPLE_RATE).fill(10_000),
      sampleRate: CALL_SAMPLE_RATE,
      channels: 1,
    });
    next.end();
    expect(level(frames(1))).toBe(10_000);
  });
});

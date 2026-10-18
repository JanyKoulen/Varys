import { describe, expect, it } from "vitest";
import { fakeAudioSource } from "../../src/core/fakes.js";
import { createMicDiagnostics, observeMicrophones } from "../../src/voice/mic-diagnostics.js";

const sampleRate = 16_000;

function clock(start = 0) {
  let time = start;
  return {
    now: () => time,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

function tone(value: number, ms: number): Int16Array {
  return new Int16Array(Math.round((ms / 1000) * sampleRate)).fill(value);
}

function diagnostics(options: {
  verbose: boolean;
  time: ReturnType<typeof clock>;
  silenceMs?: number;
  minSpeechMs?: number;
  hangoverMs?: number;
  levelIntervalMs?: number;
}) {
  const lines: string[] = [];
  const warnings: string[] = [];
  const diag = createMicDiagnostics({
    verbose: options.verbose,
    log: (line) => lines.push(line),
    warn: (line) => warnings.push(line),
    nameOf: (id) => (id === "computer" ? "This computer" : id),
    now: options.time.now,
    ...(options.silenceMs === undefined ? {} : { silenceMs: options.silenceMs }),
    ...(options.minSpeechMs === undefined ? {} : { minSpeechMs: options.minSpeechMs }),
    ...(options.hangoverMs === undefined ? {} : { hangoverMs: options.hangoverMs }),
    ...(options.levelIntervalMs === undefined ? {} : { levelIntervalMs: options.levelIntervalMs }),
  });
  return { diag, lines, warnings };
}

describe("microphone diagnostics", () => {
  it("logs the loudest level of each device on the interval", () => {
    const time = clock();
    const { diag, lines } = diagnostics({ verbose: true, time, levelIntervalMs: 5000 });
    diag.observe("computer", tone(10_000, 100));
    diag.observe("phone", tone(0, 100));
    time.advance(5000);
    diag.observe("computer", tone(0, 100));
    diag.observe("phone", tone(0, 100));
    expect(lines).toEqual(["microphone This computer: -10 dBFS", "microphone phone: silent"]);
  });

  it("stays quiet about the level unless asked", () => {
    const time = clock();
    const { diag, lines } = diagnostics({ verbose: false, time, levelIntervalMs: 1000 });
    diag.observe("computer", tone(10_000, 100));
    time.advance(1000);
    diag.observe("computer", tone(10_000, 100));
    expect(lines).toEqual([]);
  });

  it("warns once when a device sends silence for 30 seconds", () => {
    const time = clock();
    const { diag, warnings } = diagnostics({ verbose: false, time });
    diag.observe("computer", tone(0, 100));
    time.advance(29_000);
    diag.observe("computer", tone(0, 100));
    expect(warnings).toEqual([]);
    time.advance(1000);
    diag.observe("computer", tone(0, 100));
    diag.observe("computer", tone(0, 100));
    expect(warnings).toEqual([
      "This computer's microphone has been silent for 30s. Check that it is selected and unmuted.",
    ]);
  });

  it("does not warn about a microphone that is being used", () => {
    const time = clock();
    const { diag, warnings } = diagnostics({ verbose: false, time });
    diag.observe("computer", tone(0, 100));
    time.advance(20_000);
    diag.observe("computer", tone(8000, 100));
    time.advance(20_000);
    diag.observe("computer", tone(0, 100));
    expect(warnings).toEqual([]);
  });

  it("logs a speech segment once it ends", () => {
    const time = clock();
    const { diag, lines } = diagnostics({
      verbose: true,
      time,
      levelIntervalMs: 60_000,
      minSpeechMs: 200,
      hangoverMs: 100,
    });
    diag.observe("computer", tone(8000, 250));
    diag.observe("computer", tone(0, 100));
    expect(lines).toEqual(["speech on This computer, 0.3s"]);
  });

  it("ignores a short blip and hides speech segments unless asked", () => {
    const time = clock();
    const quiet = diagnostics({
      verbose: false,
      time,
      minSpeechMs: 200,
      hangoverMs: 100,
    });
    quiet.diag.observe("computer", tone(8000, 500));
    quiet.diag.observe("computer", tone(0, 100));
    expect(quiet.lines).toEqual([]);

    const verbose = diagnostics({
      verbose: true,
      time,
      levelIntervalMs: 60_000,
      minSpeechMs: 200,
      hangoverMs: 100,
    });
    verbose.diag.observe("computer", tone(8000, 100));
    verbose.diag.observe("computer", tone(0, 100));
    expect(verbose.lines).toEqual([]);
  });
});

describe("observeMicrophones", () => {
  it("shows the diagnostics each chunk and then forgets the device", () => {
    const seen: string[] = [];
    const source = fakeAudioSource();
    const tapped = observeMicrophones(source, {
      observe: (deviceId) => seen.push(`hear ${deviceId}`),
      forget: (deviceId) => seen.push(`forget ${deviceId}`),
    });
    const chunks: number[] = [];
    const stop = tapped.onAudio("computer", (audio) => chunks.push(audio.length));
    source.emit("computer", tone(1000, 100));
    stop();
    expect(seen).toEqual(["hear computer", "forget computer"]);
    expect(chunks).toEqual([1600]);
  });
});

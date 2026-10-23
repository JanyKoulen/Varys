import { afterEach, describe, expect, it, vi } from "vitest";
import { audioStreamOf, silence } from "../../src/core/fakes.js";
import type { AudioStream } from "../../src/core/providers.js";
import { playbackMessage } from "../../src/sensors/binary.js";
import {
  coalesceChunks,
  createSensorHub,
  FRAME_MAX_AGE_MS,
  type SensorConnection,
} from "../../src/sensors/hub.js";
import type { SensorServerMessage } from "../../src/sensors/protocol.js";
import { fakeJpeg } from "./fixtures.js";

function fakeConnection() {
  const json: SensorServerMessage[] = [];
  const binary: Uint8Array[] = [];
  const connection: SensorConnection = {
    sendJson: (message) => json.push(message),
    sendBinary: (bytes) => binary.push(bytes),
    bufferedAmount: () => 0,
  };
  return { connection, json, binary };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

afterEach(() => {
  vi.useRealTimers();
});

describe("frame source", () => {
  it("returns the latest frame of a connected device", async () => {
    let time = 0;
    const hub = createSensorHub(() => time);
    const sensor = hub.attach("phone", fakeConnection().connection);
    const first = fakeJpeg(10);
    const second = fakeJpeg(20);
    sensor.frame(first);
    time += 500;
    sensor.frame(second);
    expect(await hub.frameSource.latestFrame("phone")).toBe(second);
  });

  it("drops frames that arrive faster than ten per second", async () => {
    let time = 0;
    const hub = createSensorHub(() => time);
    const sensor = hub.attach("phone", fakeConnection().connection);
    const first = fakeJpeg(10);
    sensor.frame(first);
    time += 50;
    sensor.frame(fakeJpeg(20));
    expect(await hub.frameSource.latestFrame("phone")).toBe(first);
  });

  it("rejects unknown devices, devices without frames, and stale frames", async () => {
    let time = 0;
    const hub = createSensorHub(() => time);
    await expect(hub.frameSource.latestFrame("nope")).rejects.toThrow("not connected");
    const sensor = hub.attach("phone", fakeConnection().connection);
    await expect(hub.frameSource.latestFrame("phone")).rejects.toThrow("not sent a frame yet");
    sensor.frame(fakeJpeg());
    time += FRAME_MAX_AGE_MS + 1;
    await expect(hub.frameSource.latestFrame("phone")).rejects.toThrow("recently");
  });

  it("forgets the frame when the camera is turned off or the device leaves", async () => {
    const hub = createSensorHub();
    const sensor = hub.attach("phone", fakeConnection().connection);
    sensor.frame(fakeJpeg());
    sensor.status({ camera: false, microphone: true });
    await expect(hub.frameSource.latestFrame("phone")).rejects.toThrow("not sent a frame yet");
    sensor.detach();
    await expect(hub.frameSource.latestFrame("phone")).rejects.toThrow("not connected");
  });
});

describe("frame stats", () => {
  it("counts frames and repeats over the last five seconds", () => {
    let time = 0;
    const hub = createSensorHub(() => time);
    expect(hub.frameStats("phone")).toBeUndefined();
    const sensor = hub.attach("phone", fakeConnection().connection);
    const still = fakeJpeg(40);
    for (let i = 0; i < 10; i++) {
      time += 333;
      sensor.frame(i < 5 ? fakeJpeg(10 + i) : still);
    }
    expect(hub.frameStats("phone")).toEqual({ framesPerSecond: 2, repeatedPerSecond: 0.8 });
    time += 6000;
    expect(hub.frameStats("phone")).toEqual({ framesPerSecond: 0, repeatedPerSecond: 0 });
  });

  it("reports the size of the last frame", () => {
    const hub = createSensorHub();
    const sensor = hub.attach("phone", fakeConnection().connection);
    const frame = fakeJpeg(64);
    frame.set([0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x80, 0x01, 0x68], 2);
    sensor.frame(frame);
    expect(hub.frameStats("phone")).toMatchObject({ width: 360, height: 640 });
  });
});

describe("microphone audio", () => {
  it("is delivered to the handlers of that device only, until unsubscribed", () => {
    const hub = createSensorHub();
    const heard: number[] = [];
    const other: number[] = [];
    const stop = hub.audioSource.onAudio("phone", (samples) => heard.push(samples.length));
    hub.audioSource.onAudio("computer", (samples) => other.push(samples.length));
    const sensor = hub.attach("phone", fakeConnection().connection);
    sensor.audio(new Int16Array(1600));
    stop();
    sensor.audio(new Int16Array(1600));
    expect(heard).toEqual([1600]);
    expect(other).toEqual([]);
  });

  it("keeps a subscription across reconnects", () => {
    const hub = createSensorHub();
    const heard: number[] = [];
    hub.audioSource.onAudio("phone", (samples) => heard.push(samples.length));
    hub.attach("phone", fakeConnection().connection).detach();
    hub.attach("phone", fakeConnection().connection).audio(new Int16Array(5));
    expect(heard).toEqual([5]);
  });

  it("ignores a connection that was replaced", () => {
    const hub = createSensorHub();
    const heard: number[] = [];
    hub.audioSource.onAudio("phone", (samples) => heard.push(samples.length));
    const old = hub.attach("phone", fakeConnection().connection);
    hub.attach("phone", fakeConnection().connection);
    old.audio(new Int16Array(10));
    old.detach();
    expect(heard).toEqual([]);
    expect(hub.status("phone")).toBeDefined();
  });
});

describe("audio sink", () => {
  it("streams chunks and resolves when the device has played them", async () => {
    const hub = createSensorHub();
    const { connection, json, binary } = fakeConnection();
    const sensor = hub.attach("phone", connection);
    const done = hub.audioSink.play("phone", audioStreamOf([silence(2400), silence(2400)]));
    await tick();

    // Two 100 ms chunks are merged into one buffer for the page.
    expect(binary.map((bytes) => playbackMessage.parse(bytes).samples.length)).toEqual([4800]);
    const end = json.find((message) => message.type === "play-end");
    expect(end).toBeDefined();
    let resolved = false;
    done.then(() => {
      resolved = true;
    });
    await tick();
    expect(resolved).toBe(false);

    sensor.played(end?.type === "play-end" ? end.streamId : -1);
    await done;
  });

  it("splits long chunks into pieces the page accepts", async () => {
    const hub = createSensorHub();
    const { connection, json, binary } = fakeConnection();
    const sensor = hub.attach("phone", connection);
    const done = hub.audioSink.play("phone", audioStreamOf([silence(24_000 * 10)]));
    await tick();
    expect(binary.length).toBe(2);
    const end = json.find((message) => message.type === "play-end");
    sensor.played(end?.type === "play-end" ? end.streamId : -1);
    await done;
  });

  it("rejects when the device is not connected or leaves mid-playback", async () => {
    const hub = createSensorHub();
    await expect(hub.audioSink.play("nope", audioStreamOf([silence(10)]))).rejects.toThrow(
      "not connected",
    );
    const sensor = hub.attach("phone", fakeConnection().connection);
    const done = hub.audioSink.play("phone", audioStreamOf([silence(10)]));
    await tick();
    sensor.detach();
    await expect(done).rejects.toThrow("disconnected");
  });

  it("stops at once when told to, also audio the device already has", async () => {
    const hub = createSensorHub();
    const { connection, json, binary } = fakeConnection();
    hub.attach("phone", connection);
    const stop = new AbortController();
    let more = () => {};
    const waiting = new Promise<void>((resolve) => {
      more = resolve;
    });
    // A speech whose next sentence isn't ready yet.
    const audio = (async function* () {
      yield silence(24_000);
      await waiting;
      yield silence(24_000);
    })();
    const done = hub.audioSink.play("phone", audio, stop.signal);
    await tick();
    expect(hub.speaking.isSpeaking("phone")).toBe(true);
    stop.abort();
    const stopped = json.find((message) => message.type === "play-stop");
    expect(stopped).toBeDefined();
    more();
    await done;
    expect(binary).toHaveLength(1);
    expect(json.some((message) => message.type === "play-end")).toBe(false);
    expect(hub.speaking.isSpeaking("phone")).toBe(false);
  });

  it("plays nothing once already stopped", async () => {
    const hub = createSensorHub();
    const { connection, binary } = fakeConnection();
    hub.attach("phone", connection);
    await hub.audioSink.play("phone", audioStreamOf([silence(10)]), AbortSignal.abort());
    expect(binary).toHaveLength(0);
  });

  it("gives up waiting for the device after the audio length plus a grace period", async () => {
    vi.useFakeTimers();
    const hub = createSensorHub();
    hub.attach("phone", fakeConnection().connection);
    const done = hub.audioSink.play("phone", audioStreamOf([silence(24_000)]));
    await vi.advanceTimersByTimeAsync(11_100);
    await expect(done).resolves.toBeUndefined();
  });
});

describe("speaking signal", () => {
  it("is on from the first chunk until the device has played everything", async () => {
    const hub = createSensorHub();
    const { connection, json } = fakeConnection();
    const sensor = hub.attach("phone", connection);
    const changes: Array<[string, boolean]> = [];
    hub.speaking.onSpeaking((deviceId, speaking) => changes.push([deviceId, speaking]));

    const first = hub.audioSink.play("phone", audioStreamOf([silence(100)]));
    const second = hub.audioSink.play("phone", audioStreamOf([silence(100)]));
    await tick();
    expect(hub.speaking.isSpeaking("phone")).toBe(true);
    expect(hub.speaking.isSpeaking("computer")).toBe(false);

    const ends = json.flatMap((message) => (message.type === "play-end" ? [message.streamId] : []));
    sensor.played(ends[0] ?? -1);
    await first;
    expect(hub.speaking.isSpeaking("phone")).toBe(true);
    sensor.played(ends[1] ?? -1);
    await second;
    expect(hub.speaking.isSpeaking("phone")).toBe(false);
    expect(changes).toEqual([
      ["phone", true],
      ["phone", false],
    ]);
  });

  it("is off between replies of a stream that stays open", async () => {
    let clock = 0;
    const hub = createSensorHub(() => clock);
    hub.attach("phone", fakeConnection().connection);
    let push = (_samples: Int16Array) => {};
    let end = () => {};
    const stream: AudioStream = {
      async *[Symbol.asyncIterator]() {
        const queue: Int16Array[] = [];
        let wake = () => {};
        let ended = false;
        push = (samples) => {
          queue.push(samples);
          wake();
        };
        end = () => {
          ended = true;
          wake();
        };
        for (;;) {
          const samples = queue.shift();
          if (samples !== undefined) {
            yield { samples, sampleRate: 16_000, channels: 1 };
            continue;
          }
          if (ended) return;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      },
    };
    const done = hub.audioSink.play("phone", stream);
    await tick();
    expect(hub.speaking.isSpeaking("phone")).toBe(false);
    push(new Int16Array(16_000));
    await tick();
    expect(hub.speaking.isSpeaking("phone")).toBe(true);
    clock += 1500;
    expect(hub.speaking.isSpeaking("phone")).toBe(false);
    end();
    await tick();
    expect(hub.speaking.isSpeaking("phone")).toBe(true);
    void done.catch(() => {});
  });

  it("turns off when playback fails", async () => {
    const hub = createSensorHub();
    const sensor = hub.attach("phone", fakeConnection().connection);
    const done = hub.audioSink.play("phone", audioStreamOf([silence(10)]));
    await tick();
    sensor.detach();
    await expect(done).rejects.toThrow();
    expect(hub.speaking.isSpeaking("phone")).toBe(false);
  });
});

describe("change notifications", () => {
  it("fire on attach, status and detach", () => {
    const hub = createSensorHub();
    let changes = 0;
    hub.onChange(() => changes++);
    const sensor = hub.attach("phone", fakeConnection().connection);
    sensor.status({ camera: true, microphone: true });
    expect(hub.status("phone")).toEqual({ camera: true, microphone: true });
    sensor.detach();
    expect(changes).toBe(3);
  });
});

describe("coalesceChunks", () => {
  const lengths = async (chunks: AsyncIterable<{ samples: Int16Array; sampleRate: number }>) => {
    const out: string[] = [];
    for await (const chunk of chunks) out.push(`${chunk.samples.length}@${chunk.sampleRate}`);
    return out;
  };

  it("merges small chunks until each holds the minimum, then flushes the rest", async () => {
    // 1200 samples at 24 kHz is 50 ms.
    const audio = audioStreamOf([1200, 1200, 1200, 1200, 600].map((n) => silence(n)));
    expect(await lengths(coalesceChunks(audio, 150))).toEqual(["3600@24000", "1800@24000"]);
  });

  it("passes a chunk that is already long enough through on its own", async () => {
    const audio = audioStreamOf([silence(24_000), silence(100)]);
    expect(await lengths(coalesceChunks(audio, 150))).toEqual(["24000@24000", "100@24000"]);
  });

  it("does not merge chunks with different sample rates", async () => {
    const audio = audioStreamOf([silence(100, 24_000), silence(100, 16_000)]);
    expect(await lengths(coalesceChunks(audio, 150))).toEqual(["100@24000", "100@16000"]);
  });

  it("keeps the samples in order", async () => {
    const audio = audioStreamOf([
      { sampleRate: 1000, channels: 1, samples: new Int16Array([1, 2]) },
      { sampleRate: 1000, channels: 1, samples: new Int16Array([3]) },
    ]);
    const out: number[] = [];
    for await (const chunk of coalesceChunks(audio, 10)) out.push(...chunk.samples);
    expect(out).toEqual([1, 2, 3]);
  });
});

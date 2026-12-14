import { getEventListeners } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AudioStream } from "../../src/core/providers.js";
import { FRAME_SAMPLES } from "../../src/sensors/call-audio.js";
import {
  CALL_WAIT_MS,
  createSensorHub,
  ECHO_TAIL_MS,
  FRAME_MAX_AGE_MS,
  PHOTO_WAIT_MS,
  PLAYOUT_MS,
  type SensorConnection,
} from "../../src/sensors/hub.js";
import type { SensorServerMessage } from "../../src/sensors/protocol.js";
import { audioStreamOf, silence } from "../fakes.js";
import { createFakePeer } from "./fake-peer.js";
import { fakeJpeg } from "./fixtures.js";

function fakeConnection() {
  const json: SensorServerMessage[] = [];
  const connection: SensorConnection = { sendJson: (message) => json.push(message) };
  return { connection, json };
}

/** A device with its call up. */
function connected(hub: ReturnType<typeof createSensorHub>, deviceId = "phone") {
  const sensor = hub.attach(deviceId, fakeConnection().connection);
  const peer = createFakePeer();
  sensor.call(peer);
  return { sensor, peer };
}

function tone(value: number, samples: number, sampleRate = 24_000, channels = 1) {
  return { sampleRate, channels, samples: new Int16Array(samples * channels).fill(value) };
}

/** Distinct sample values in order, each with how many samples it lasted. */
function runs(samples: Int16Array): [number, number][] {
  const out: [number, number][] = [];
  for (const value of samples) {
    const last = out.at(-1);
    if (last !== undefined && last[0] === value) last[1] += 1;
    else out.push([value, 1]);
  }
  return out;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

afterEach(() => {
  vi.useRealTimers();
});

describe("frame source", () => {
  it("returns the latest frame of a connected device", async () => {
    let time = 0;
    const hub = createSensorHub({ now: () => time });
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
    const hub = createSensorHub({ now: () => time });
    const sensor = hub.attach("phone", fakeConnection().connection);
    const first = fakeJpeg(10);
    sensor.frame(first);
    time += 50;
    sensor.frame(fakeJpeg(20));
    expect(await hub.frameSource.latestFrame("phone")).toBe(first);
  });

  it("rejects unknown devices, devices without frames, and stale frames", async () => {
    let time = 0;
    const hub = createSensorHub({ now: () => time });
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

describe("device events", () => {
  it("hands each event on with the device it came from", () => {
    const hub = createSensorHub();
    const heard: unknown[] = [];
    hub.onEvent((deviceId, event) => heard.push([deviceId, event]));
    const sensor = hub.attach("doorbell", fakeConnection().connection);
    sensor.event({ name: "doorbell_pressed", data: "someone rang" });
    expect(heard).toEqual([["doorbell", { name: "doorbell_pressed", data: "someone rang" }]]);
  });

  it("keeps the picture sent just before an event, even right after another frame", async () => {
    let time = 0;
    const hub = createSensorHub({ now: () => time });
    const sensor = hub.attach("doorbell", fakeConnection().connection);
    sensor.frame(fakeJpeg(10));
    time += 20;
    const who = fakeJpeg(30);
    sensor.frame(who);
    sensor.event({ name: "doorbell_pressed" });
    expect(await hub.frameSource.latestFrame("doorbell")).toBe(who);
  });

  it("doesn't take an old frame for the picture of a new event", async () => {
    let time = 0;
    const hub = createSensorHub({ now: () => time });
    const sensor = hub.attach("doorbell", fakeConnection().connection);
    sensor.frame(fakeJpeg(10));
    time += 20;
    sensor.frame(fakeJpeg(30));
    time += 60_000;
    sensor.event({ name: "doorbell_pressed" });
    await expect(hub.frameSource.latestFrame("doorbell")).rejects.toThrow("recently");
  });

  it("drops events a device sends too fast, saying so once, and takes them again later", () => {
    let time = 0;
    const lines: string[] = [];
    const hub = createSensorHub({
      now: () => time,
      log: (id, line) => lines.push(`${id} ${line}`),
    });
    const heard: string[] = [];
    hub.onEvent((_id, event) => heard.push(event.name));
    const sensor = hub.attach("button", fakeConnection().connection);
    for (let press = 0; press < 30; press++) sensor.event({ name: "pressed" });
    expect(heard).toHaveLength(10);
    expect(lines).toEqual(["button sends events too fast; dropped some"]);
    time += 3000;
    for (let press = 0; press < 5; press++) sensor.event({ name: "pressed" });
    expect(heard).toHaveLength(13);
  });

  it("ignores events from a connection that was replaced", () => {
    const hub = createSensorHub();
    const heard: string[] = [];
    hub.onEvent((_id, event) => heard.push(event.name));
    const old = hub.attach("doorbell", fakeConnection().connection);
    hub.attach("doorbell", fakeConnection().connection);
    old.event({ name: "doorbell_pressed" });
    expect(heard).toEqual([]);
  });
});

describe("a device in use", () => {
  it("says the user is using a device, at most every two seconds", () => {
    let time = 0;
    const hub = createSensorHub({ now: () => time });
    const heard: string[] = [];
    hub.onInUse((deviceId) => heard.push(deviceId));
    const sensor = hub.attach("phone", fakeConnection().connection);
    sensor.inUse();
    time += 500;
    sensor.inUse();
    expect(heard).toEqual(["phone"]);
    time += 2000;
    sensor.inUse();
    expect(heard).toEqual(["phone", "phone"]);
    // Not from a connection that was replaced.
    hub.attach("phone", fakeConnection().connection);
    time += 5000;
    sensor.inUse();
    expect(heard).toHaveLength(2);
  });
});

describe("photos", () => {
  /** A phone whose page says it takes photos. */
  function photoPhone(hub: ReturnType<typeof createSensorHub>) {
    const { connection, json } = fakeConnection();
    const sensor = hub.attach("phone", connection);
    sensor.status({ camera: true, microphone: true, photos: true });
    return { sensor, json };
  }

  it("asks the device for a photo and resolves with what it sends back", async () => {
    const hub = createSensorHub();
    const { sensor, json } = photoPhone(hub);
    const photo = fakeJpeg(5000);
    const preview = fakeJpeg(100);
    const taking = hub.frameSource.takePhoto?.("phone");
    expect(json).toEqual([{ type: "take-photo", photoId: 1 }]);
    // A photo nobody asked for, or for another request, is ignored.
    sensor.photo(99, fakeJpeg(7), fakeJpeg(7));
    sensor.photo(1, photo, preview);
    await expect(taking).resolves.toEqual({ jpeg: photo, preview });
  });

  it("shows the newest frame when the device sends no preview", async () => {
    const hub = createSensorHub();
    const { sensor } = photoPhone(hub);
    const frame = fakeJpeg(30);
    sensor.frame(frame);
    const taking = hub.frameSource.takePhoto?.("phone");
    sensor.photo(1, fakeJpeg(5000), new Uint8Array(0));
    await expect(taking).resolves.toMatchObject({ preview: frame });
  });

  it("gives nothing for a device that can't take photos or has its camera off", async () => {
    const hub = createSensorHub();
    const { connection, json } = fakeConnection();
    const sensor = hub.attach("phone", connection);
    sensor.status({ camera: true, microphone: true });
    await expect(hub.frameSource.takePhoto?.("phone")).resolves.toBeUndefined();
    sensor.status({ camera: false, microphone: true, photos: true });
    await expect(hub.frameSource.takePhoto?.("phone")).resolves.toBeUndefined();
    expect(json).toEqual([]);
    await expect(hub.frameSource.takePhoto?.("tablet")).rejects.toThrow("not connected");
  });

  it("rejects when the device couldn't take it, took too long or left", async () => {
    vi.useFakeTimers();
    const hub = createSensorHub();
    const { sensor } = photoPhone(hub);

    const failed = hub.frameSource.takePhoto?.("phone");
    sensor.photoFailed(1, "The camera shows no picture yet");
    await expect(failed).rejects.toThrow("The camera shows no picture yet");

    const slow = hub.frameSource.takePhoto?.("phone");
    const slowResult = expect(slow).rejects.toThrow("didn't send its photo in time");
    await vi.advanceTimersByTimeAsync(PHOTO_WAIT_MS);
    await slowResult;
    // Too late now.
    sensor.photo(2, fakeJpeg(), fakeJpeg());

    const leaving = hub.frameSource.takePhoto?.("phone");
    sensor.detach();
    await expect(leaving).rejects.toThrow("disconnected before sending its photo");
  });
});

describe("frame stats", () => {
  it("counts frames and repeats over the last five seconds", () => {
    let time = 0;
    const hub = createSensorHub({ now: () => time });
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
  it("is delivered at 16 kHz in 100 ms pieces to that device's handlers, until unsubscribed", () => {
    const hub = createSensorHub();
    const heard: number[] = [];
    const other: number[] = [];
    const stop = hub.audioSource.onAudio("phone", (samples) => heard.push(samples.length));
    hub.audioSource.onAudio("computer", (samples) => other.push(samples.length));
    const { peer } = connected(hub);
    for (let i = 0; i < 5; i++) peer.hear(new Int16Array(FRAME_SAMPLES));
    stop();
    for (let i = 0; i < 5; i++) peer.hear(new Int16Array(FRAME_SAMPLES));
    expect(heard).toEqual([1600]);
    expect(other).toEqual([]);
  });

  it("keeps the level of what was heard", () => {
    const hub = createSensorHub();
    const heard: Int16Array[] = [];
    hub.audioSource.onAudio("phone", (samples) => heard.push(samples));
    const { peer } = connected(hub);
    peer.hear(new Int16Array(4800).fill(1234));
    expect(runs(heard[0] ?? new Int16Array(0))).toEqual([[1234, 1600]]);
  });

  it("is silence while Varys talks on a device that hears its own speaker", async () => {
    vi.useFakeTimers();
    let clock = 0;
    const hub = createSensorHub({ now: () => clock });
    const levels: number[] = [];
    hub.audioSource.onAudio("box", (samples) => levels.push(Math.max(...samples)));
    const sensor = hub.attach("box", fakeConnection().connection);
    const peer = Object.assign(createFakePeer(), { echoCancelling: false });
    sensor.call(peer);
    const hearTone = () => peer.hear(new Int16Array(4800).fill(500));

    hearTone();
    const playing = hub.audioSink.play("box", audioStreamOf([tone(1000, 2400)]));
    await vi.advanceTimersByTimeAsync(0);
    peer.pull(5);
    // Varys's own voice comes back through the microphone, and is heard as silence.
    hearTone();
    peer.pull(1);
    clock += PLAYOUT_MS;
    await vi.advanceTimersByTimeAsync(PLAYOUT_MS);
    await playing;
    hearTone();
    // A little after it has played, the room is heard again.
    clock += ECHO_TAIL_MS;
    hearTone();
    expect(levels).toEqual([500, 0, 0, 500]);
  });

  it("stops listening while Varys talks once a device finds it can't cancel echo", async () => {
    vi.useFakeTimers();
    const hub = createSensorHub({ now: () => 0 });
    const levels: number[] = [];
    hub.audioSource.onAudio("box", (samples) => levels.push(Math.max(...samples)));
    const sensor = hub.attach("box", fakeConnection().connection);
    // As the Windows helper is, until its echo canceller has started or failed.
    const peer = Object.assign(createFakePeer(), { echoCancelling: true });
    sensor.call(peer);
    const hearTone = () => peer.hear(new Int16Array(4800).fill(500));

    const playing = hub.audioSink.play("box", audioStreamOf([tone(1000, 2400)]));
    await vi.advanceTimersByTimeAsync(0);
    peer.pull(5);
    hearTone();
    peer.echoCancelling = false;
    hearTone();
    peer.pull(1);
    await vi.advanceTimersByTimeAsync(PLAYOUT_MS);
    await playing;
    expect(levels).toEqual([500, 0]);
  });

  it("keeps a subscription across reconnects", () => {
    const hub = createSensorHub();
    const heard: number[] = [];
    hub.audioSource.onAudio("phone", (samples) => heard.push(samples.length));
    connected(hub).sensor.detach();
    connected(hub).peer.hear(new Int16Array(4800));
    expect(heard).toEqual([1600]);
  });

  it("ignores a connection or call that was replaced", () => {
    const hub = createSensorHub();
    const heard: number[] = [];
    hub.audioSource.onAudio("phone", (samples) => heard.push(samples.length));
    const old = connected(hub);
    const newer = hub.attach("phone", fakeConnection().connection);
    old.peer.hear(new Int16Array(4800));
    old.sensor.detach();
    expect(hub.status("phone")).toBeDefined();

    const first = createFakePeer();
    newer.call(first);
    newer.call(createFakePeer());
    expect(first.closed).toBe(true);
    first.hear(new Int16Array(4800));
    expect(heard).toEqual([]);
  });
});

describe("audio sink", () => {
  it("plays speech in 20 ms frames at 48 kHz and resolves once it has had time to play", async () => {
    vi.useFakeTimers();
    const hub = createSensorHub();
    const { peer } = connected(hub);
    let resolved = false;
    const done = hub.audioSink.play("phone", audioStreamOf([tone(1000, 1200), tone(1000, 1200)]));
    void done.then(() => {
      resolved = true;
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(peer.pull().length).toBe(FRAME_SAMPLES);
    // The half step after the last sample blends into audio that never comes.
    expect(runs(peer.pull(5))).toEqual([
      [1000, 4799 - FRAME_SAMPLES],
      [0, FRAME_SAMPLES * 5 - (4799 - FRAME_SAMPLES)],
    ]);
    await vi.advanceTimersByTimeAsync(PLAYOUT_MS - 1);
    expect(resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(resolved).toBe(true);
  });

  it("sends silence while there is nothing to say", () => {
    const { peer } = connected(createSensorHub());
    expect(runs(peer.pull(3))).toEqual([[0, FRAME_SAMPLES * 3]]);
  });

  it("turns stereo and other rates into one continuous 48 kHz channel", async () => {
    vi.useFakeTimers();
    const hub = createSensorHub();
    const { peer } = connected(hub);
    const stereo = tone(0, 1600, 16_000, 2);
    for (let i = 0; i < stereo.samples.length; i += 2) {
      stereo.samples[i] = 3000;
      stereo.samples[i + 1] = 1000;
    }
    const done = hub.audioSink.play("phone", audioStreamOf([stereo]));
    await vi.advanceTimersByTimeAsync(0);
    expect(runs(peer.pull(6))).toEqual([
      [2000, 4798],
      [0, FRAME_SAMPLES + 2],
    ]);
    await vi.advanceTimersByTimeAsync(PLAYOUT_MS);
    await done;
  });

  it("mixes two streams that play at once", async () => {
    vi.useFakeTimers();
    const hub = createSensorHub();
    const { peer } = connected(hub);
    const first = hub.audioSink.play("phone", audioStreamOf([tone(1000, 2400)]));
    const second = hub.audioSink.play("phone", audioStreamOf([tone(500, 2400)]));
    await vi.advanceTimersByTimeAsync(0);
    expect(runs(peer.pull(5))).toEqual([
      [1500, 4799],
      [0, 1],
    ]);
    await vi.advanceTimersByTimeAsync(PLAYOUT_MS);
    await Promise.all([first, second]);
  });

  it("waits a moment for the call of a device that just connected", async () => {
    vi.useFakeTimers();
    const hub = createSensorHub();
    const sensor = hub.attach("phone", fakeConnection().connection);
    const done = hub.audioSink.play("phone", audioStreamOf([tone(1000, 2400)]));
    await vi.advanceTimersByTimeAsync(1000);
    const peer = createFakePeer();
    sensor.call(peer);
    await vi.advanceTimersByTimeAsync(0);
    expect(runs(peer.pull(5))).toEqual([
      [1000, 4799],
      [0, 1],
    ]);
    await vi.advanceTimersByTimeAsync(PLAYOUT_MS);
    await done;
  });

  it("rejects when the device is not connected or has no call", async () => {
    vi.useFakeTimers();
    const hub = createSensorHub();
    await expect(hub.audioSink.play("nope", audioStreamOf([silence(10)]))).rejects.toThrow(
      "not connected",
    );
    hub.attach("phone", fakeConnection().connection);
    const done = hub.audioSink.play("phone", audioStreamOf([silence(10)]));
    const failed = expect(done).rejects.toThrow("no audio connection");
    await vi.advanceTimersByTimeAsync(CALL_WAIT_MS);
    await failed;
  });

  it("rejects when the device leaves or its call drops mid-playback", async () => {
    const hub = createSensorHub();
    const left = connected(hub);
    const first = hub.audioSink.play("phone", audioStreamOf([tone(1000, 24_000)]));
    await tick();
    left.sensor.detach();
    await expect(first).rejects.toThrow("disconnected");
    expect(left.peer.closed).toBe(true);

    const dropped = connected(hub);
    const second = hub.audioSink.play("phone", audioStreamOf([tone(1000, 24_000)]));
    await tick();
    dropped.peer.close();
    await expect(second).rejects.toThrow("lost its audio connection");
  });

  it("fails at once when the call drops while the speech waits for its next sentence", async () => {
    const hub = createSensorHub();
    const { peer } = connected(hub);
    const speaking: boolean[] = [];
    hub.speaking.onSpeaking((_, on) => speaking.push(on));
    let more = () => {};
    const waiting = new Promise<void>((resolve) => {
      more = resolve;
    });
    // A reply the agent is still writing: its next sentence may be a long while yet.
    const audio = (async function* () {
      yield tone(1000, 24_000);
      await waiting;
      yield tone(1000, 24_000);
    })();
    const done = hub.audioSink.play("phone", audio);
    await tick();
    peer.pull();
    peer.close();
    await expect(done).rejects.toThrow("lost its audio connection");
    expect(speaking).toEqual([true, false]);
    more();
  });

  it("stops at once when told to, dropping what is queued", async () => {
    const hub = createSensorHub();
    const { peer } = connected(hub);
    const stop = new AbortController();
    let more = () => {};
    const waiting = new Promise<void>((resolve) => {
      more = resolve;
    });
    // A speech whose next sentence isn't ready yet.
    const audio = (async function* () {
      yield tone(1000, 24_000);
      await waiting;
      yield tone(1000, 24_000);
    })();
    const done = hub.audioSink.play("phone", audio, stop.signal);
    await tick();
    peer.pull();
    expect(hub.speaking.isSpeaking("phone")).toBe(true);
    stop.abort();
    await done;
    more();
    await tick();
    expect(runs(peer.pull(5))).toEqual([[0, FRAME_SAMPLES * 5]]);
    expect(hub.speaking.isSpeaking("phone")).toBe(false);
  });

  it("tells the provider its speech isn't wanted once stopped", async () => {
    const hub = createSensorHub();
    connected(hub);
    const stop = new AbortController();
    let more = () => {};
    const waiting = new Promise<void>((resolve) => {
      more = resolve;
    });
    let closed = false;
    const audio = (async function* () {
      try {
        yield tone(1000, 24_000);
        await waiting;
        yield tone(1000, 24_000);
        yield tone(1000, 24_000);
      } finally {
        closed = true;
      }
    })();
    const done = hub.audioSink.play("phone", audio, stop.signal);
    await tick();
    stop.abort();
    await done;
    // Its next sentence comes in, and it is closed rather than left waiting to be read.
    more();
    await tick();
    expect(closed).toBe(true);
  });

  it("stops waiting for a call that isn't up yet once told to, without failing", async () => {
    vi.useFakeTimers();
    const hub = createSensorHub();
    const sensor = hub.attach("phone", fakeConnection().connection);
    const stop = new AbortController();
    let settled: string | undefined;
    hub.audioSink.play("phone", audioStreamOf([tone(1000, 2400)]), stop.signal).then(
      () => {
        settled = "played";
      },
      (error: Error) => {
        settled = error.message;
      },
    );
    await vi.advanceTimersByTimeAsync(1000);
    stop.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe("played");
    // The call coming up later plays nothing.
    const peer = createFakePeer();
    sensor.call(peer);
    await vi.advanceTimersByTimeAsync(CALL_WAIT_MS);
    expect(runs(peer.pull(5))).toEqual([[0, FRAME_SAMPLES * 5]]);
  });

  it("leaves nothing listening on a signal that outlives the speech", async () => {
    vi.useFakeTimers();
    const hub = createSensorHub();
    const sensor = hub.attach("phone", fakeConnection().connection);
    const conversation = new AbortController();
    // One waits for the call, the rest play through it.
    const first = hub.audioSink.play(
      "phone",
      audioStreamOf([tone(1000, 480)]),
      conversation.signal,
    );
    await vi.advanceTimersByTimeAsync(100);
    const peer = createFakePeer();
    sensor.call(peer);
    const rest = Array.from({ length: 3 }, () =>
      hub.audioSink.play("phone", audioStreamOf([tone(1000, 480)]), conversation.signal),
    );
    for (let frame = 0; frame < 20; frame++) {
      peer.pull();
      await vi.advanceTimersByTimeAsync(20);
    }
    await vi.advanceTimersByTimeAsync(PLAYOUT_MS);
    await Promise.all([first, ...rest]);
    expect(getEventListeners(conversation.signal, "abort")).toHaveLength(0);
  });

  it("plays nothing once already stopped", async () => {
    const hub = createSensorHub();
    const { peer } = connected(hub);
    await hub.audioSink.play("phone", audioStreamOf([tone(1000, 2400)]), AbortSignal.abort());
    expect(runs(peer.pull(5))).toEqual([[0, FRAME_SAMPLES * 5]]);
  });

  it("reads no more than about a second ahead of what has played", async () => {
    vi.useFakeTimers();
    const hub = createSensorHub();
    const { peer } = connected(hub);
    let read = 0;
    const stream: AudioStream = {
      async *[Symbol.asyncIterator]() {
        for (let i = 0; i < 50; i++) {
          read += 1;
          yield tone(1000, 2400);
        }
      },
    };
    const done = hub.audioSink.play("phone", stream);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toBe(11);
    peer.pull(10);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toBe(13);
    for (let i = 0; i < 250; i++) {
      peer.pull();
      await vi.advanceTimersByTimeAsync(0);
    }
    await vi.advanceTimersByTimeAsync(PLAYOUT_MS);
    await done;
  });

  it("plays a short sentence at once when nothing more is coming right away", async () => {
    vi.useFakeTimers();
    let time = 0;
    const hub = createSensorHub({ now: () => time });
    const { peer } = connected(hub);
    const stream: AudioStream = {
      async *[Symbol.asyncIterator]() {
        // "Okay." is 300 ms, under the half second the device buffers; the next sentence
        // is still being made.
        yield tone(1000, 7200);
        await new Promise((resolve) => setTimeout(resolve, 2000));
      },
    };
    const done = hub.audioSink.play("phone", stream);
    await vi.advanceTimersByTimeAsync(0);
    expect(runs(peer.pull())).toEqual([[0, FRAME_SAMPLES]]);
    await vi.advanceTimersByTimeAsync(40);
    time += 40;
    expect(runs(peer.pull())).toEqual([[1000, FRAME_SAMPLES]]);
    await vi.advanceTimersByTimeAsync(3000);
    time += 3000;
    peer.pull(20);
    await vi.advanceTimersByTimeAsync(PLAYOUT_MS);
    await done;
  });

  it("logs the breaks heard when speech arrives slower than it plays", async () => {
    vi.useFakeTimers();
    const lines: string[] = [];
    let time = 0;
    const hub = createSensorHub({
      now: () => time,
      log: (id, line) => lines.push(`${id} ${line}`),
    });
    const { peer } = connected(hub);
    const stream: AudioStream = {
      async *[Symbol.asyncIterator]() {
        // 200 ms of speech every 800 ms, more than the half second it buffers.
        for (let i = 0; i < 3; i++) {
          yield tone(1000, 4800);
          await new Promise((resolve) => setTimeout(resolve, 800));
        }
      },
    };
    const done = hub.audioSink.play("phone", stream);
    for (let i = 0; i < 150; i++) {
      await vi.advanceTimersByTimeAsync(20);
      time += 20;
      peer.pull();
    }
    await vi.advanceTimersByTimeAsync(PLAYOUT_MS);
    await done;
    expect(lines).toEqual([
      "phone ran out of Varys's speech 2 times while playing it; the audio arrived too slowly",
    ]);
  });
});

describe("speaking signal", () => {
  it("is on from the first chunk until the device has had time to play everything", async () => {
    vi.useFakeTimers();
    const hub = createSensorHub();
    const { peer } = connected(hub);
    const changes: [string, boolean][] = [];
    hub.speaking.onSpeaking((deviceId, speaking) => changes.push([deviceId, speaking]));

    const first = hub.audioSink.play("phone", audioStreamOf([tone(1000, 2400)]));
    const second = hub.audioSink.play("phone", audioStreamOf([tone(1000, 4800)]));
    await vi.advanceTimersByTimeAsync(0);
    peer.pull();
    expect(hub.speaking.isSpeaking("phone")).toBe(true);
    expect(hub.speaking.isSpeaking("computer")).toBe(false);

    peer.pull(4);
    await vi.advanceTimersByTimeAsync(PLAYOUT_MS);
    await first;
    expect(hub.speaking.isSpeaking("phone")).toBe(true);
    peer.pull(5);
    await vi.advanceTimersByTimeAsync(PLAYOUT_MS);
    await second;
    expect(hub.speaking.isSpeaking("phone")).toBe(false);
    expect(changes).toEqual([
      ["phone", true],
      ["phone", false],
    ]);
  });

  it("is off between replies of a stream that stays open", async () => {
    let clock = 0;
    const hub = createSensorHub({ now: () => clock });
    const { peer } = connected(hub);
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
    push(new Int16Array(16_000).fill(1000));
    await tick();
    peer.pull();
    expect(hub.speaking.isSpeaking("phone")).toBe(true);
    peer.pull(60);
    clock += 1500;
    expect(hub.speaking.isSpeaking("phone")).toBe(false);
    push(new Int16Array(1600).fill(1000));
    end();
    await tick();
    peer.pull();
    expect(hub.speaking.isSpeaking("phone")).toBe(true);
    void done.catch(() => {});
  });

  it("turns off when playback fails", async () => {
    const hub = createSensorHub();
    const { sensor } = connected(hub);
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

describe("speakers that play whole lines", () => {
  it("hands each line to the player, speaking while it plays", async () => {
    const hub = createSensorHub();
    const sensor = hub.attach("cast", fakeConnection().connection, {
      camera: false,
      microphone: false,
    });
    let finish = () => {};
    const heard: number[] = [];
    sensor.player({
      async play(audio) {
        for await (const chunk of audio) heard.push(chunk.samples.length);
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
      },
    });
    const speaking: boolean[] = [];
    hub.speaking.onSpeaking((_, now) => speaking.push(now));
    expect(hub.calling("cast")).toBe(true);
    expect(hub.audioSink.playsLines?.("cast")).toBe(true);
    const done = hub.audioSink.play("cast", audioStreamOf([tone(1000, 240), tone(1000, 120)]));
    await tick();
    expect(heard).toEqual([240, 120]);
    expect(hub.speaking.isSpeaking("cast")).toBe(true);
    finish();
    await done;
    expect(hub.speaking.isSpeaking("cast")).toBe(false);
    expect(speaking).toEqual([true, false]);
  });

  it("passes the stop on, and plays nothing once stopped", async () => {
    const hub = createSensorHub();
    const sensor = hub.attach("cast", fakeConnection().connection);
    const signals: (AbortSignal | undefined)[] = [];
    sensor.player({
      async play(_audio, signal) {
        signals.push(signal);
      },
    });
    const stop = new AbortController();
    await hub.audioSink.play("cast", audioStreamOf([tone(1, 10)]), stop.signal);
    expect(signals).toEqual([stop.signal]);
    stop.abort();
    await hub.audioSink.play("cast", audioStreamOf([tone(1, 10)]), stop.signal);
    expect(signals).toHaveLength(1);
  });

  it("fails the line when the player does", async () => {
    const hub = createSensorHub();
    hub.attach("cast", fakeConnection().connection).player({
      play: async () => {
        throw new Error("the speaker didn't answer");
      },
    });
    await expect(hub.audioSink.play("cast", audioStreamOf([tone(1, 10)]))).rejects.toThrow(
      "the speaker didn't answer",
    );
    expect(hub.speaking.isSpeaking("cast")).toBe(false);
  });
});

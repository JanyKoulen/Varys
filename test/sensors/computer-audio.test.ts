import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FRAME_SAMPLES } from "../../src/sensors/call-audio.js";
import {
  type AudioBackend,
  alsaBackend,
  createComputerAudioPeer,
  ECHO_SINK,
  ECHO_SOURCE,
  leftoverEchoCancellers,
  pulseBackend,
  pulseDevices,
  startComputerAudio,
  windowsBackend,
} from "../../src/sensors/computer-audio.js";

interface FakeProcess {
  process: ChildProcess;
  command: string;
  args: string[];
  stdout: PassThrough;
  stderr: PassThrough;
  /** Every sample written to its stdin, in order. */
  written: number[];
  killed: boolean;
  exit(code: number | null): void;
}

function fakeProcess(command: string, args: string[]): FakeProcess {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const written: number[] = [];
  stdin.on("data", (chunk: Buffer) => {
    for (let index = 0; index + 1 < chunk.length; index += 2) {
      written.push(chunk.readInt16LE(index));
    }
  });
  const emitter = new EventEmitter();
  const fake: FakeProcess = {
    process: undefined as unknown as ChildProcess,
    command,
    args,
    stdout,
    stderr,
    written,
    killed: false,
    exit: (code) => emitter.emit("exit", code),
  };
  fake.process = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    kill: () => {
      fake.killed = true;
      return true;
    },
  }) as unknown as ChildProcess;
  return fake;
}

/** A backend with a recorder and a player of its own, or one process for both. */
function fakeBackend(options: { shared?: boolean; echoCancelling?: boolean } = {}) {
  const runs: Array<{ recorder: FakeProcess; player: FakeProcess }> = [];
  let closes = 0;
  const backend: AudioBackend = {
    label: "Fake audio",
    echoCancelling: options.echoCancelling ?? true,
    start() {
      const recorder = fakeProcess("record", []);
      const player = options.shared === true ? recorder : fakeProcess("play", []);
      runs.push({ recorder, player });
      return { recorder: recorder.process, player: player.process };
    },
    async close() {
      closes += 1;
    },
  };
  return { backend, runs, closes: () => closes };
}

/** A peer started on Varys's side with a mixer that says `speech()` for each frame. */
function setup(speech: () => number = () => 0, options: { shared?: boolean } = {}) {
  const fake = fakeBackend(options);
  const lines: string[] = [];
  const heard: number[] = [];
  let pulled = 0;
  const peer = createComputerAudioPeer({ backend: fake.backend, log: (line) => lines.push(line) });
  let closed = false;
  peer.onClose(() => {
    closed = true;
  });
  peer.start({
    nextFrame: () => {
      pulled += 1;
      return new Int16Array(FRAME_SAMPLES).fill(speech());
    },
    heard: (samples) => heard.push(...samples),
  });
  return { peer, ...fake, lines, heard, pulled: () => pulled, closed: () => closed };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("the computer's own audio", () => {
  it("hands on what the microphone hears, even when a sample is split between reads", async () => {
    const t = setup();
    const recorder = t.runs[0]?.recorder;
    recorder?.stdout.write(Buffer.from([0x01, 0x00, 0xff]));
    recorder?.stdout.write(Buffer.from([0xff]));
    await new Promise((resolve) => setImmediate(resolve));
    expect(t.heard).toEqual([1, -1]);
    t.peer.close();
  });

  it("takes Varys's audio in real time and sends the player nothing while Varys is quiet", async () => {
    vi.useFakeTimers();
    const t = setup();
    await vi.advanceTimersByTimeAsync(1000);
    // Fifty 20 ms frames in a second, all silence, none sent.
    expect(t.pulled()).toBe(50);
    expect(t.runs[0]?.player.written).toEqual([]);
    t.peer.close();
  });

  it("keeps taking Varys's audio when the computer's clock is set back", async () => {
    vi.useFakeTimers();
    const t = setup();
    await vi.advanceTimersByTimeAsync(1000);
    // The clock is corrected a minute back, as time sync may do.
    vi.setSystemTime(Date.now() - 60_000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.pulled()).toBe(100);
    t.peer.close();
  });

  it("sends speech with a little silence ahead of it, and stops half a second after it ends", async () => {
    vi.useFakeTimers();
    let value = 0;
    const t = setup(() => value);
    await vi.advanceTimersByTimeAsync(200);
    value = 7;
    await vi.advanceTimersByTimeAsync(100);
    value = 0;
    await vi.advanceTimersByTimeAsync(2000);
    const written = t.runs[0]?.player.written ?? [];
    const lead = written.findIndex((sample) => sample !== 0);
    // 120 ms of silence at 48 kHz, then the speech, then 500 ms of its silence.
    expect(lead).toBe(5760);
    expect(written.filter((sample) => sample === 7)).toHaveLength(5 * FRAME_SAMPLES);
    expect(written.length - lead - 5 * FRAME_SAMPLES).toBe(25 * FRAME_SAMPLES);
    // Talking again starts with a fresh lead.
    const sent = written.length;
    value = 3;
    await vi.advanceTimersByTimeAsync(40);
    const again = written.slice(sent);
    expect(again.findIndex((sample) => sample !== 0)).toBe(5760);
    t.peer.close();
  });

  it("starts recording and playing again when they stop, and says when it is back", async () => {
    vi.useFakeTimers();
    const t = setup();
    t.runs[0]?.player.exit(1);
    // The recorder of the same run is stopped with it.
    expect(t.runs[0]?.recorder.killed).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.runs).toHaveLength(2);
    t.runs[1]?.recorder.stdout.write(Buffer.from([0, 0]));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.lines).toContain("Computer audio is back");
    expect(t.closed()).toBe(false);
    t.peer.close();
  });

  it("tries once a minute after it keeps failing, and closes at once without a microphone", async () => {
    vi.useFakeTimers();
    const t = setup();
    for (let attempt = 0; attempt < 6; attempt++) {
      t.runs.at(-1)?.recorder.exit(1);
      await vi.advanceTimersByTimeAsync(2000);
    }
    expect(t.runs).toHaveLength(6);
    expect(t.lines).toContain("Computer audio keeps stopping; trying again every minute");
    await vi.advanceTimersByTimeAsync(58_000);
    expect(t.runs).toHaveLength(7);
    t.runs.at(-1)?.recorder.exit(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.runs).toHaveLength(8);
    // Said once, and back when the microphone is heard again.
    expect(t.lines.filter((line) => line.includes("keeps stopping"))).toHaveLength(1);
    t.runs.at(-1)?.recorder.stdout.write(Buffer.from([0, 0]));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.lines.at(-1)).toBe("Computer audio is back");
    expect(t.closed()).toBe(false);
    t.peer.close();
    expect(t.closes()).toBe(1);

    const windows = setup(() => 0, { shared: true });
    windows.runs[0]?.recorder.exit(2);
    await vi.advanceTimersByTimeAsync(5000);
    expect(windows.runs).toHaveLength(1);
    expect(windows.closed()).toBe(true);
    expect(windows.lines).toContain(
      "Computer audio is off: the microphone or speaker could not be opened",
    );
  });

  it("starts again only once the backend set up again what it lost", async () => {
    vi.useFakeTimers();
    const t = setup();
    let lost = true;
    t.backend.recover = async () => {
      if (lost) throw new Error("the echo canceller couldn't be loaded again; trying again");
    };
    t.runs[0]?.recorder.exit(1);
    await vi.advanceTimersByTimeAsync(4000);
    expect(t.runs).toHaveLength(1);
    expect(t.lines).toEqual([
      "Computer audio: the echo canceller couldn't be loaded again; trying again",
    ]);
    lost = false;
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.runs).toHaveLength(2);
    t.peer.close();
  });

  it("logs what the tools say, but not the breaks between sentences", async () => {
    const t = setup();
    t.runs[0]?.player.stderr.write("underrun!!! (at least 12.3 ms long)\nStream error: gone\n");
    await new Promise((resolve) => setImmediate(resolve));
    expect(t.lines).toEqual(["Computer audio: Stream error: gone"]);
    t.peer.close();
  });

  it("closes its processes and undoes the setup when closed", () => {
    const t = setup();
    t.peer.close();
    expect(t.runs[0]?.recorder.killed).toBe(true);
    expect(t.runs[0]?.player.killed).toBe(true);
    expect(t.closes()).toBe(1);
    expect(t.closed()).toBe(true);
  });

  it("says whether its microphone hears its own speaker", () => {
    expect(
      createComputerAudioPeer({ backend: fakeBackend().backend, log: () => {} }).echoCancelling,
    ).toBe(true);
    expect(
      createComputerAudioPeer({
        backend: fakeBackend({ echoCancelling: false }).backend,
        log: () => {},
      }).echoCancelling,
    ).toBe(false);
  });
});

describe("the computer's own devices", () => {
  it("lists them as they change, and starts recording and playing again on a picked one", async () => {
    const fake = fakeBackend();
    const listed = [{ uid: "bluez_output.A0", name: "JBL Flip 5", input: false, output: true }];
    const reroutes: unknown[] = [];
    fake.backend.devices = async () => listed;
    fake.backend.reroute = async (route) => {
      reroutes.push(route);
    };
    const lines: string[] = [];
    const peer = createComputerAudioPeer({
      backend: fake.backend,
      log: (line) => lines.push(line),
      devicesMs: 5,
    });
    let changes = 0;
    peer.routes?.onDevices(() => {
      changes += 1;
    });
    peer.start({ nextFrame: () => new Int16Array(960), heard: () => {} });
    await vi.waitFor(() => expect(peer.routes?.devices()).toEqual(listed));
    expect(changes).toBe(1);
    peer.routes?.use({ speaker: "bluez_output.A0" });
    await vi.waitFor(() => expect(fake.runs).toHaveLength(2));
    expect(reroutes).toEqual([{ speaker: "bluez_output.A0" }]);
    expect(lines).toContain("Computer audio now uses the default microphone and JBL Flip 5");
    // The first recorder was stopped for it: its exit starts nothing more.
    fake.runs[0]?.recorder.exit(0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fake.runs).toHaveLength(2);
    peer.close();
  });

  it("has none to pick from a sound system that can't list them", () => {
    const peer = createComputerAudioPeer({ backend: fakeBackend().backend, log: () => {} });
    expect(peer.routes).toBeUndefined();
  });
});

/** A sound system that answers the commands it is given, as `answers` says. */
function fakeSystem(answers: Record<string, string | Error>) {
  const commands: string[] = [];
  const spawned: FakeProcess[] = [];
  const exits: Array<() => void> = [];
  return {
    commands,
    spawned,
    exits,
    deps: {
      run: async (command: string, args: string[]) => {
        const line = [command, ...args].join(" ");
        commands.push(line);
        const answer = Object.entries(answers).find(([start]) => line.startsWith(start))?.[1];
        if (answer instanceof Error) throw answer;
        return { stdout: answer ?? "" };
      },
      spawn: (command: string, args: string[]) => {
        const fake = fakeProcess(command, args);
        spawned.push(fake);
        return fake.process;
      },
      atExit: (undo: () => void) => {
        exits.push(undo);
        return () => {
          exits.splice(exits.indexOf(undo), 1);
        };
      },
    },
  };
}

describe("PulseAudio and PipeWire", () => {
  it("records and plays through the echo canceller it loads, and unloads it when done", async () => {
    const system = fakeSystem({
      "pactl list short modules":
        "3\tmodule-echo-cancel\taec_method=webrtc source_name=varys_mic\n",
      "pactl load-module": "27\n",
    });
    const backend = await pulseBackend({}, system.deps);
    expect(backend?.label).toBe("PulseAudio with echo cancelling");
    expect(backend?.echoCancelling).toBe(true);
    // What an earlier Varys left behind goes first.
    expect(system.commands).toContain("pactl unload-module 3");
    expect(system.commands.find((line) => line.startsWith("pactl load-module"))).toContain(
      "module-echo-cancel aec_method=webrtc source_name=varys_mic sink_name=varys_speaker",
    );
    backend?.start();
    expect(system.spawned.map((fake) => [fake.command, fake.args.at(-2)])).toEqual([
      ["parec", `--device=${ECHO_SOURCE}`],
      ["pacat", `--device=${ECHO_SINK}`],
    ]);
    expect(system.spawned[0]?.args).toContain("--rate=48000");
    // Should Varys stop without closing the audio, it unloads it as it exits.
    expect(system.exits).toHaveLength(1);
    await backend?.close?.();
    expect(system.commands.at(-1)).toBe("pactl unload-module 27");
    // Closing unloaded it already: nothing is left to do at exit.
    expect(system.exits).toHaveLength(0);
  });

  it("uses the devices it was given, without echo cancelling when it won't load", async () => {
    const system = fakeSystem({ "pactl load-module": new Error("Module initialization failed") });
    const backend = await pulseBackend(
      { microphone: "alsa_input.usb", speaker: "alsa_output.usb" },
      system.deps,
    );
    // Once with names for the sound settings, once without.
    const loads = system.commands.filter((line) => line.startsWith("pactl load-module"));
    expect(loads).toHaveLength(2);
    expect(loads[0]).toContain("source_master=alsa_input.usb sink_master=alsa_output.usb");
    expect(backend?.echoCancelling).toBe(false);
    expect(backend?.label).toBe("PulseAudio");
    backend?.start();
    expect(system.spawned.map((fake) => fake.args.at(-2))).toEqual([
      "--device=alsa_input.usb",
      "--device=alsa_output.usb",
    ]);
  });

  it("lists the microphones and speakers, without what speakers play or Varys's own", async () => {
    const system = fakeSystem({
      "pactl -f json list sources": JSON.stringify([
        { name: "alsa_input.usb-Speakerphone", description: "USB Speakerphone" },
        { name: "alsa_output.pci.analog-stereo.monitor", description: "Monitor of Built-in" },
        { name: ECHO_SOURCE, description: "Varys microphone" },
      ]),
      "pactl -f json list sinks": JSON.stringify([
        { name: "bluez_output.A0_B1", description: "JBL Flip 5\u001b[2J" },
      ]),
    });
    expect(await pulseDevices(system.deps.run, "sources")).toEqual([
      { uid: "alsa_input.usb-Speakerphone", name: "USB Speakerphone" },
    ]);
    expect(await pulseDevices(system.deps.run, "sinks")).toEqual([
      { uid: "bluez_output.A0_B1", name: "JBL Flip 5[2J" },
    ]);
  });

  it("reads an older pactl's English listing when it has no JSON", async () => {
    const system = fakeSystem({
      "pactl -f json": new Error("Invalid option"),
      "env LC_ALL=C pactl list sinks":
        "Sink #0\n\tState: RUNNING\n\tName: alsa_output.pci.analog-stereo\n\tDescription: Built-in Audio Analog Stereo\n\tDriver: x\n\nSink #1\n\tName: varys_speaker\n\tDescription: Varys speaker\n",
    });
    expect(await pulseDevices(system.deps.run, "sinks")).toEqual([
      { uid: "alsa_output.pci.analog-stereo", name: "Built-in Audio Analog Stereo" },
    ]);
  });

  it("moves its echo canceller to a picked device, and back to config.json's", async () => {
    const system = fakeSystem({ "pactl load-module": "27\n" });
    const backend = await pulseBackend({ speaker: "alsa_output.usb" }, system.deps);
    await backend?.reroute?.({ microphone: "bluez_input.A0" });
    expect(system.commands.slice(-2)).toEqual([
      "pactl unload-module 27",
      expect.stringContaining("source_master=bluez_input.A0 sink_master=alsa_output.usb"),
    ]);
    backend?.start();
    expect(system.spawned.map((fake) => fake.args.at(-2))).toEqual([
      `--device=${ECHO_SOURCE}`,
      `--device=${ECHO_SINK}`,
    ]);
    // Only the one loaded last is left to unload at exit.
    expect(system.exits).toHaveLength(1);
  });

  it("loads the echo canceller again when the sound system restarted without it", async () => {
    const answers: Record<string, string | Error> = {
      "pactl load-module": "27\n",
      "pactl list short sources": `0\talsa_input.usb\tmodule-alsa-card.c\n1\t${ECHO_SOURCE}\tmodule-echo-cancel.c\n`,
    };
    const system = fakeSystem(answers);
    const backend = await pulseBackend({ microphone: "alsa_input.usb" }, system.deps);
    await backend?.recover?.();
    expect(system.commands.filter((line) => line.startsWith("pactl load-module"))).toHaveLength(1);
    // A restart forgot it: it is loaded again on the same microphone.
    answers["pactl list short sources"] = "0\talsa_input.usb\tmodule-alsa-card.c\n";
    answers["pactl load-module"] = "31\n";
    await backend?.recover?.();
    expect(system.commands.at(-1)).toContain("source_master=alsa_input.usb");
    // Only the new one is unloaded at exit, as the old number may name another module now.
    expect(system.exits).toHaveLength(1);
    answers["pactl load-module"] = new Error("failed");
    await expect(backend?.recover?.()).rejects.toThrow("couldn't be loaded again");
    expect(system.exits).toHaveLength(0);
    answers["pactl load-module"] = "32\n";
    await backend?.recover?.();
    await backend?.close?.();
    expect(system.commands.at(-1)).toBe("pactl unload-module 32");
    expect(system.exits).toHaveLength(0);
  });

  it("records and plays a picked device itself when the echo canceller won't load", async () => {
    const system = fakeSystem({ "pactl load-module": new Error("failed") });
    const backend = await pulseBackend({}, system.deps);
    await backend?.reroute?.({ speaker: "bluez_output.A0_B1" });
    backend?.start();
    expect(system.spawned.map((fake) => fake.args.at(-2))).toEqual([
      // The default microphone: no device named.
      "--client-name=Varys",
      "--device=bluez_output.A0_B1",
    ]);
  });

  it("loads no echo canceller for headphones", async () => {
    const system = fakeSystem({});
    const backend = await pulseBackend({ noEcho: true }, system.deps);
    expect(system.commands.some((line) => line.startsWith("pactl load-module"))).toBe(false);
    expect(backend?.echoCancelling).toBe(true);
  });

  it("isn't there without a sound service", async () => {
    const system = fakeSystem({ "pactl info": new Error("Connection refused") });
    expect(await pulseBackend({}, system.deps)).toBeUndefined();
  });

  it("finds only the echo cancellers Varys loaded", () => {
    expect(
      leftoverEchoCancellers(
        [
          "3\tmodule-echo-cancel\taec_method=webrtc source_name=varys_mic sink_name=varys_speaker",
          "4\tmodule-echo-cancel\tsource_name=my_own_mic",
          "5\tmodule-null-sink\tsink_name=varys_mic",
        ].join("\n"),
      ),
    ).toEqual(["3"]);
  });
});

describe("ALSA", () => {
  it("records and plays 48 kHz mono on the devices it was given", async () => {
    const system = fakeSystem({});
    const backend = await alsaBackend({ microphone: "plughw:1" }, system.deps);
    expect(backend?.echoCancelling).toBe(false);
    backend?.start();
    const [recorder, player] = system.spawned;
    expect(recorder?.command).toBe("arecord");
    expect(recorder?.args.join(" ")).toContain("-t raw -f S16_LE -r 48000 -c 1 -D plughw:1");
    expect(player?.command).toBe("aplay");
    expect(player?.args).not.toContain("-D");
  });

  it("isn't there without its tools", async () => {
    const system = fakeSystem({ arecord: new Error("not found") });
    expect(await alsaBackend({}, system.deps)).toBeUndefined();
  });
});

describe("Windows", () => {
  it("lists the microphones and speakers its helper finds, and starts it on a picked one", async () => {
    // The helper already built, as the first start leaves it.
    const binDir = await mkdtemp(join(tmpdir(), "varys-bin-"));
    const source = await readFile(new URL("../../native/windows-audio.cs", import.meta.url));
    const hash = createHash("sha256").update(source).digest("hex").slice(0, 12);
    const helper = join(binDir, `varys-audio-${hash}.exe`);
    await writeFile(helper, "");
    try {
      const system = fakeSystem({
        [`${helper} --list`]:
          'devices [{"uid":"USB Speakerphone","name":"USB Speakerphone","input":true,"output":false},{"uid":"Speakers (Realtek)","name":"Speakers (Realtek)","input":false,"output":true}]\r\n',
      });
      const backend = await windowsBackend({ microphone: "USB" }, binDir, () => {}, system.deps);
      if ("reason" in backend) throw new Error(backend.reason);
      expect(await backend.devices?.()).toEqual([
        { uid: "USB Speakerphone", name: "USB Speakerphone", input: true, output: false },
        { uid: "Speakers (Realtek)", name: "Speakers (Realtek)", input: false, output: true },
      ]);
      await backend.reroute?.({ speaker: "Speakers (Realtek)" });
      backend.start();
      expect(system.spawned[0]?.args).toEqual([
        "--microphone",
        "USB",
        "--speaker",
        "Speakers (Realtek)",
      ]);
    } finally {
      await rm(binDir, { recursive: true, force: true });
    }
  });
});

describe("starting the computer's audio", () => {
  it("says why it is off when Windows has no compiler", async () => {
    const lines: string[] = [];
    // A folder without the helper built in it, on a computer without the C# compiler.
    const peer = await startComputerAudio({
      binDir: "/nonexistent/varys-bin",
      settings: {},
      log: (line) => lines.push(line),
      platform: "win32",
    });
    if (process.platform === "win32") {
      peer?.close();
      return;
    }
    expect(peer).toBeUndefined();
    expect(lines.at(-1)).toMatch(/^Computer audio is off \(.*C# compiler.*\); using the console/);
  });
});

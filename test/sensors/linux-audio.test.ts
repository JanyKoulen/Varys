import { describe, expect, it } from "vitest";
import {
  alsaBackend,
  ECHO_SINK,
  ECHO_SOURCE,
  leftoverEchoCancellers,
  pulseBackend,
  pulseDevices,
} from "../../src/sensors/linux-audio.js";
import { fakeSystem } from "./fake-audio-process.js";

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

  it("lists the microphones and speakers, without what speakers play, stand-ins or Varys's own", async () => {
    const system = fakeSystem({
      "pactl -f json list sources": JSON.stringify([
        { name: "alsa_input.usb-Speakerphone", description: "USB Speakerphone" },
        { name: "alsa_output.pci.analog-stereo.monitor", description: "Monitor of Built-in" },
        { name: ECHO_SOURCE, description: "Varys microphone" },
      ]),
      "pactl -f json list sinks": JSON.stringify([
        { name: "bluez_output.A0_B1", description: "JBL Flip 5\u001b[2J" },
        { name: "auto_null", description: "Dummy Output" },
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

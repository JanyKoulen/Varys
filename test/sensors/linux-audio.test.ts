import { describe, expect, it } from "vitest";
import {
  alsaBackend,
  ECHO_SINK,
  ECHO_SOURCE,
  leftoverEchoCancellers,
  pulseBackend,
  pulseDefaults,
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

  it("reads the sound system's default microphone and speaker, leaving out Varys's own", async () => {
    const info = (sink: string) =>
      `Server Name: PulseAudio (on PipeWire 1.0.5)\nDefault Sink: ${sink}\nDefault Source: alsa_input.pci.analog-stereo\n`;
    const system = fakeSystem({ "env LC_ALL=C pactl info": info("bluez_output.A0_B1.1") });
    expect(await pulseDefaults(system.deps.run)).toEqual({
      microphone: "alsa_input.pci.analog-stereo",
      speaker: "bluez_output.A0_B1.1",
    });
    const own = fakeSystem({ "env LC_ALL=C pactl info": info(ECHO_SINK) });
    expect((await pulseDefaults(own.deps.run)).speaker).toBeUndefined();
  });

  it("moves its echo canceller to new default devices, as when headphones are plugged in", async () => {
    const answers: Record<string, string | Error> = {
      "pactl load-module": "27\n",
      "env LC_ALL=C pactl info": "Default Sink: alsa_output.pci\nDefault Source: alsa_input.pci\n",
    };
    const system = fakeSystem(answers);
    const backend = await pulseBackend({}, system.deps);
    expect(await backend?.followDefaults?.()).toBe(false);
    expect(system.commands.filter((line) => line.startsWith("pactl load-module"))).toHaveLength(1);

    answers["env LC_ALL=C pactl info"] =
      "Default Sink: bluez_output.A0\nDefault Source: alsa_input.pci\n";
    answers["pactl load-module"] = "28\n";
    expect(await backend?.followDefaults?.()).toBe(true);
    const load = system.commands.at(-1) ?? "";
    expect(system.commands.at(-2)).toBe("pactl unload-module 27");
    // Loaded without naming devices, so it takes the defaults as they are now.
    expect(load).toContain("pactl load-module module-echo-cancel");
    expect(load).not.toContain("master=");
    // Varys's own speaker made the default isn't a move.
    answers["env LC_ALL=C pactl info"] =
      `Default Sink: ${ECHO_SINK}\nDefault Source: alsa_input.pci\n`;
    expect(await backend?.followDefaults?.()).toBe(false);
    await backend?.close?.();
    expect(system.commands.at(-1)).toBe("pactl unload-module 28");
  });

  it("stays on the devices config.json names", async () => {
    const answers: Record<string, string | Error> = {
      "pactl load-module": "27\n",
      "env LC_ALL=C pactl info": "Default Sink: alsa_output.pci\nDefault Source: alsa_input.pci\n",
    };
    const system = fakeSystem(answers);
    const backend = await pulseBackend(
      { microphone: "alsa_input.usb", speaker: "alsa_output.usb" },
      system.deps,
    );
    answers["env LC_ALL=C pactl info"] = "Default Sink: bluez_output.A0\nDefault Source: x\n";
    expect(await backend?.followDefaults?.()).toBe(false);
    expect(system.commands.filter((line) => line.startsWith("pactl unload-module"))).toEqual([]);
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

  it("records and plays config.json's devices itself when the echo canceller won't load", async () => {
    const system = fakeSystem({ "pactl load-module": new Error("failed") });
    const backend = await pulseBackend({ speaker: "bluez_output.A0_B1" }, system.deps);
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

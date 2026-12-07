import { describe, expect, it } from "vitest";
import { varysPaths } from "../../src/core/paths.js";
import { defaultConfig } from "../../src/setup/config.js";
import { modelInstallers } from "../../src/setup/models.js";

const paths = varysPaths({ VARYS_HOME: "/home/user/.varys" });

describe("modelInstallers", () => {
  it("fetches the local voices only for local voices, and sounds, turns and faces after start", async () => {
    const list = async (mode: "openai" | "local") =>
      (await modelInstallers(defaultConfig(mode, "claude-code"), paths)).map(
        ({ label, background }) => `${label}${background ? " later" : ""}`,
      );
    const shared = [
      "wake word (wake-word)",
      "speech detector (speech-detector)",
      "voice recognition (voice-recognition)",
    ];
    const after = [
      "sound detector (sounds) later",
      "turn detector (turn) later",
      "person detector (rf-detr-nano-int8)",
      "face recognition (face-detector-yunet) later",
      "face recognition (face-embedder-sface) later",
    ];
    expect(await list("openai")).toEqual([
      ...shared,
      "nearby speech check (nearby-speech)",
      ...after,
    ]);
    expect(await list("local")).toEqual([
      ...shared,
      "Kokoro voice (kokoro)",
      "Parakeet speech recognition (parakeet)",
      ...after,
    ]);
  });

  it("fetches only the local model a mixed config uses", async () => {
    const labels = (
      await modelInstallers({ voice: { speechToText: { provider: "parakeet" } } }, paths)
    ).map((installer) => installer.label);
    expect(labels).toContain("Parakeet speech recognition (parakeet)");
    expect(labels).not.toContain("Kokoro voice (kokoro)");
  });

  it("fetches the nearby speech check only when speech would otherwise go to the cloud", async () => {
    const labels = async (config: unknown) =>
      (await modelInstallers(config, paths)).map((installer) => installer.label);
    const check = "nearby speech check (nearby-speech)";
    expect(await labels({ voice: { speechToText: { provider: "openai" } } })).toContain(check);
    expect(await labels({ voice: { speechToText: { provider: "parakeet" } } })).not.toContain(
      check,
    );
    expect(
      await labels({
        voice: { speechToText: { provider: "openai" } },
        conversation: { attention: false },
      }),
    ).not.toContain(check);
  });

  it("follows the detector chosen in the config", async () => {
    const labels = (
      await modelInstallers(
        {
          vision: {
            detector: { provider: "rf-detr-nano", model: "fp32" },
            faces: { enabled: false },
          },
        },
        paths,
      )
    ).map((installer) => installer.label);
    expect(labels.at(-1)).toBe("person detector (rf-detr-nano)");
  });
});

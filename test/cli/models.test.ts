import { describe, expect, it } from "vitest";
import { defaultConfig } from "../../src/cli/config.js";
import { modelInstallers } from "../../src/cli/models.js";
import { varysPaths } from "../../src/core/paths.js";

const paths = varysPaths({ VARYS_HOME: "/home/user/.varys" });

describe("modelInstallers", () => {
  it("installs every voice model, the configured person detector and the face models", async () => {
    for (const mode of ["openai", "local"] as const) {
      const labels = (await modelInstallers(defaultConfig(mode, "claude-code"), paths)).map(
        (installer) => installer.label,
      );
      expect(labels).toEqual([
        "wake word (wake-word)",
        "speech detector (speech-detector)",
        "voice recognition (voice-recognition)",
        "Kokoro voice (kokoro)",
        "Parakeet speech recognition (parakeet)",
        "sound detector (sounds)",
        "person detector (rf-detr-nano-int8)",
        "face recognition (face-detector-yunet)",
        "face recognition (face-embedder-sface)",
      ]);
    }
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

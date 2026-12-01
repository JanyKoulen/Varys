import { errorMessage } from "../core/unknown.js";
import type { ModelInstaller } from "../setup/models.js";

// The models Varys needs to hear and see the user are fetched again when they are missing or
// cut short, e.g. a setup stopped partway through a download or a disk that filled up, instead
// of Varys starting deaf and asking the user to run setup again. Home Assistant does the like
// for an integration that isn't ready yet: it tries again by itself rather than giving up.

/** Megabytes, as people read them: "620 MB". */
function megabytes(bytes: number): string {
  return `${Math.round(bytes / 1_000_000)} MB`;
}

/**
 * Downloads each model Varys can't run without that isn't whole, saying so, before the parts
 * that use it start. One that can't be downloaded, e.g. with no internet, is left: those parts
 * then say they are off, and the next start tries again. Never throws.
 */
export async function repairModels(
  installers: readonly ModelInstaller[],
  print: (line: string) => void,
  warn: (line: string) => void,
): Promise<void> {
  for (const installer of installers) {
    // The others are fetched by the part that uses them, once Varys runs.
    if (installer.background) continue;
    try {
      if (await installer.installed()) continue;
      const name = installer.label.replace(/ \(.*\)$/, "");
      print(
        `  Getting the ${name} model again (${megabytes(installer.bytes)}): it's missing or was cut short.`,
      );
      let reported = 0;
      await installer.install((received, total) => {
        if (received - reported >= total / 4 && received < total) {
          reported = received;
          print(`  ${name}: ${megabytes(received)} of ${megabytes(total)}`);
        }
      });
      print(`  The ${name} model is ready.`);
    } catch (error) {
      warn(
        `Couldn't download the ${installer.label} model (${errorMessage(error)}); Varys tries again next time it starts.`,
      );
    }
  }
}

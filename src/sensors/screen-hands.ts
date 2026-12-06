import { createLinuxScreen } from "./linux-screen.js";
import { createMacScreen } from "./mac-screen.js";
import { ScreenError, type ScreenHands } from "./screen-control.js";

// Which hands this computer has for screen-control.ts.

export interface ScreenHandsOptions {
  /** Where helpers Varys builds are kept, e.g. ~/.varys/bin. */
  binDir: string;
  log?: (line: string) => void;
  platform?: NodeJS.Platform;
}

/** Hands for a computer with no way to act on its screen yet: each move says so. */
function noHands(why: string): ScreenHands {
  const refuse = async (): Promise<never> => {
    throw new ScreenError("unsupported", why);
  };
  return {
    front: async () => ({}),
    scroll: refuse,
    keys: refuse,
    type: refuse,
    activate: refuse,
    open: refuse,
    close() {},
  };
}

export function computerScreenHands(options: ScreenHandsOptions): ScreenHands {
  switch (options.platform ?? process.platform) {
    case "darwin":
      return createMacScreen({
        binDir: options.binDir,
        ...(options.log === undefined ? {} : { log: options.log }),
      });
    case "linux":
      return createLinuxScreen();
    default:
      return noHands(
        "Acting on the screen isn't available on this computer yet; tell the user, or do it another way.",
      );
  }
}

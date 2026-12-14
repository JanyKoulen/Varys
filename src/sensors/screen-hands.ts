import { defined } from "../core/defined.js";
import { copyToClipboard } from "./clipboard.js";
import { createLinuxHands } from "./linux-screen.js";
import { createMacHands } from "./mac-screen.js";
import { ScreenError, type ScreenHands } from "./screen-control.js";
import { createWindowsHands } from "./windows-screen.js";

// Which hands this computer has for screen-control.ts.

export interface ScreenHandsOptions {
  /** Where helpers Varys builds are kept, e.g. ~/.varys/bin. */
  binDir: string;
  log?: (line: string) => void;
  platform?: NodeJS.Platform;
}

/**
 * Hands for a computer with no way to act on its screen yet: each move says so. Copying needs
 * no screen, so it works wherever the computer has a way to.
 */
function noHands(why: string, platform: NodeJS.Platform): ScreenHands {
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
    copy: (text) => copyToClipboard(text, { platform }),
    close() {},
  };
}

export function computerScreenHands(options: ScreenHandsOptions): ScreenHands {
  const platform = options.platform ?? process.platform;
  switch (platform) {
    case "darwin":
      return createMacHands({ binDir: options.binDir, ...defined({ log: options.log }) });
    case "linux":
      return createLinuxHands();
    case "win32":
      return createWindowsHands({ binDir: options.binDir, ...defined({ log: options.log }) });
    default:
      return noHands(
        "Acting on the screen isn't available on this computer yet; tell the user, or do it another way.",
        platform,
      );
  }
}

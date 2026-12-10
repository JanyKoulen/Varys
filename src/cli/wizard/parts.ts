import { listed } from "../../core/words.js";

/**
 * The parts of setup that `varys setup <part>` runs on their own, to change one thing without
 * going through the rest. A step that can run alone gets a line here and a case in
 * `runSetupPart`.
 */
export const setupParts = {
  agents: "which of your coding agents get Varys, and which runs what you ask",
  voice: "how Varys speaks and listens",
  name: "what Varys calls you",
  permissions: "what Varys may use, and whether it asks out loud before risky steps",
  routines: "what you want Varys for: its routines",
  sound: "whether you and Varys hear each other",
} as const;

export type SetupPart = keyof typeof setupParts;

export function isSetupPart(word: string): word is SetupPart {
  return Object.hasOwn(setupParts, word);
}

/** "agents, voice, name or permissions", for messages. */
export function partNames(): string {
  return listed(Object.keys(setupParts), "or");
}

/**
 * The parts of setup that `varys setup <part>` runs on their own, to change one thing without
 * going through the rest. A step that can run alone gets a line here and a case in
 * `runSetupPart`.
 */
export const setupParts = {
  agents: "which of your coding agents get Varys",
  voice: "how Varys hears you and speaks",
  name: "what Varys calls you",
  permissions: "what Varys may use, and whether it asks out loud before risky steps",
  routines: "what you want Varys for: its routines",
} as const;

export type SetupPart = keyof typeof setupParts;

export function isSetupPart(word: string): word is SetupPart {
  return Object.hasOwn(setupParts, word);
}

/** "voice, name and permissions", for messages. */
export function partNames(): string {
  const names = Object.keys(setupParts);
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

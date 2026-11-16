import { readFile } from "node:fs/promises";

/** Varys's living profile of the user, in the agent's memory folder. */
export const profileFileName = "profile.md";
/** Kept short: it goes into every run's prompt. */
export const profileMaxChars = 2000;

/** The profile's text, or "" when there is none yet. Clipped to the size limit. */
export async function readProfile(file: string): Promise<string> {
  let text: string;
  try {
    text = (await readFile(file, "utf8")).trim();
  } catch {
    return "";
  }
  return text.length > profileMaxChars ? `${text.slice(0, profileMaxChars)}…` : text;
}

/** How the profile is kept: short, current, and only what helps. */
export const profileRules = [
  `Keep it under ${profileMaxChars} characters, replace outdated lines instead of adding, and`,
  "drop recent-days notes once they are old. Only what helps the next conversation.",
  "Change just the lines that need it with a small edit, not a rewrite of the whole file. Start a",
  'line that will go stale with its month, like "(Nov 2026) applying to 120ft Factory", and drop',
  "it once it is a few weeks old unless it came up again. Leave out health, money, politics,",
  "religion and other people's private matters unless the user asked you to remember them.",
  'Note when they want to hear from their chats and when not ("evenings: only what needs me"),',
  'from what they say, such as "not now" or "tell me that when I\'m back": Varys decides by it.',
].join("\n");

const keepUpToDate = [
  `When you learn something lasting about the user (a fact, their current work, how their days`,
  `are going) and you may edit memory/${profileFileName}, update it.`,
  profileRules,
].join("\n");

/**
 * In a spoken conversation the user waits for every step: editing the profile there took Claude
 * up to 20 seconds before it answered. Varys asks for it once the conversation is over instead.
 */
const keepForLater = [
  `Don't read or change memory/${profileFileName} while the user waits for your answer: when the`,
  "conversation ends, Varys asks you to look back over it and update the profile then.",
].join("\n");

/**
 * The prompt section that loads the profile into a run. `inConversation`: the run answers the
 * user in a spoken conversation, and the profile is kept up to date once it ends.
 */
export function profileSection(profile: string, inConversation = false): string {
  const shown = profile.replaceAll("<", "‹").replaceAll(">", "›");
  const rules = inConversation ? keepForLater : keepUpToDate;
  return profile === ""
    ? `memory/${profileFileName}, Varys's living profile of the user, is empty.\n${rules}`
    : `What Varys knows about the user (memory/${profileFileName}):\n<profile>\n${shown}\n</profile>\n${rules}`;
}

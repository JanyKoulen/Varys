import { readFile } from "node:fs/promises";
import { writePrivateFile } from "../core/files.js";

/** Varys's living profile of the user, in the agent's memory folder. */
export const profileFileName = "profile.md";
/**
 * Kept short: it goes into every run's prompt. About half is what Varys knows of the user, the
 * rest the ways that worked on this computer.
 */
export const profileMaxChars = 3500;

/** The heading of the part of the profile that keeps what worked, the way a person keeps notes. */
const waysHeading = "## Ways that worked";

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

/** One thing the user said about themselves, under a short label, e.g. "Work". */
export interface ProfileFact {
  label: string;
  text: string;
  /** When it was said, for a line that goes stale, as "(Nov 2026) …". */
  dated?: Date;
}

/** What one answer may add to the profile. */
const maxFactChars = 400;

/**
 * Starts the profile from what the user said when Varys got to know them, as "Label: text" lines
 * under their name, once: a profile that already has something in it is left alone. Resolves
 * with whether it was written.
 */
export async function startProfile(
  file: string,
  name: string | undefined,
  facts: readonly ProfileFact[],
): Promise<boolean> {
  if ((await readProfile(file)) !== "" || facts.length === 0) return false;
  const month = new Intl.DateTimeFormat("en-US", { month: "short", year: "numeric" });
  const line = ({ label, text, dated }: ProfileFact) => {
    const said = text.trim().replace(/\s+/g, " ").slice(0, maxFactChars);
    const sentence = `${said.charAt(0).toUpperCase()}${said.slice(1)}`;
    const ended = /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
    return `${label}: ${dated === undefined ? "" : `(${month.format(dated)}) `}${ended}`;
  };
  const lines = [...(name === undefined ? [] : [`Name: ${name}.`]), ...facts.map(line)];
  await writePrivateFile(file, `${lines.join("\n")}\n`);
  return true;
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
  "Note too which jobs they want to see on screen and which done out of sight, from what they",
  'say, such as "show me" or "don\'t pull it up".',
].join("\n");

/**
 * Runs learn how this computer works the way a person does: what took working out is noted
 * once, tried first next time, and fixed when it stops working, instead of a script that
 * names one device or app and breaks when the home changes (agent workflow memory, Voyager's
 * skill library). Lines name the job and what does it, so another day's run can follow them.
 */
export const waysRules = [
  `When you had to work out how to do something here, such as which tool, app, command or`,
  `device does a job, add one short line under "${waysHeading}" at the end: the job, then what`,
  'does it, e.g. "Spotify on a speaker: the Spotify app\'s Connect menu, then play". If a line',
  "there didn't work, fix it to what worked instead, or drop it.",
].join("\n");

/** How a run uses the ways that worked: tried first, never followed blindly. */
const useWays = `Try what "${waysHeading}" in the profile says first. If it fails, find another way.`;

const keepUpToDate = [
  `When you learn something lasting about the user (a fact, their current work, how their days`,
  `are going) and you may edit memory/${profileFileName}, update it.`,
  profileRules,
  waysRules,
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
  const keep = inConversation ? keepForLater : keepUpToDate;
  const rules = profile.includes(waysHeading) ? `${useWays}\n${keep}` : keep;
  return profile === ""
    ? `memory/${profileFileName}, Varys's living profile of the user, is empty.\n${rules}`
    : `What Varys knows about the user (memory/${profileFileName}):\n<profile>\n${shown}\n</profile>\n${rules}`;
}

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

const keepUpToDate = [
  `When you learn something lasting about the user (a fact, their current work, how their days`,
  `are going) and you may edit memory/${profileFileName}, update it: under ${profileMaxChars}`,
  "characters, replace outdated lines instead of adding, and drop recent-days notes once they",
  "are old. Only what helps the next conversation.",
].join("\n");

/** The prompt section that loads the profile into a run. */
export function profileSection(profile: string): string {
  const shown = profile.replaceAll("<", "‹").replaceAll(">", "›");
  return profile === ""
    ? `memory/${profileFileName}, Varys's living profile of the user, is empty.\n${keepUpToDate}`
    : `What Varys knows about the user (memory/${profileFileName}):\n<profile>\n${shown}\n</profile>\n${keepUpToDate}`;
}

import { parseAppConfig, readConfigFile, saveUserName } from "../../../setup/config.js";
import { type Prompter, skipped } from "../prompts.js";

/**
 * What Varys calls the user. A name already there is kept without asking unless `ask` is set,
 * as when the user reviews every choice. Resolves with the name, or undefined for "you".
 */
export async function nameStep(
  p: Prompter,
  configPath: string,
  options: { step?: string; ask?: boolean } = {},
): Promise<string | undefined> {
  const saved = parseAppConfig(await readConfigFile(configPath)).conversation.userName;
  const known = saved === "the user" ? undefined : saved;
  if (known !== undefined && options.ask === false) {
    p.heading("Your name", options.step);
    p.done(`Varys calls you ${known}`);
    return known;
  }
  p.heading("What should Varys call you?", options.step);
  const answered = await p.text("Your name:", known);
  const name = answered === skipped ? undefined : answered.trim();
  if (name !== undefined && name !== "" && name.length <= 60) {
    await saveUserName(configPath, name);
    p.done(`Varys will call you ${name}`);
    return name;
  }
  p.note('Varys will just say "you".');
  return undefined;
}

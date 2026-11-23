import { macPermissions } from "../../../agents/mac-access.js";
import { listed } from "../../../core/words.js";
import type { FoundAgent } from "../../../setup/agents.js";
import { parseAppConfig, readConfigFile } from "../../../setup/config.js";
import { pickedProviders } from "../../../voice/config.js";
import type { Prompter } from "../prompts.js";
import type { MacSwitches } from "./permissions.js";

/** What setup ended with, for the last screen. */
export interface SetUp {
  name?: string;
  /** The agents that have Varys, by label. */
  agents: string[];
  hearing?: string;
  speaking?: string;
  approvalsOutLoud: boolean;
  /** The routines that are on, by label. */
  routines: readonly string[];
  /** The Mac's switches that are off, by name; none elsewhere. */
  off: string[];
}

export interface SetUpSources {
  configPath: string;
  /** The routines the routines step left on. */
  routines: readonly string[];
  /** The user's agents as setup found them. */
  agents: readonly FoundAgent[];
  /** The Mac's switches, read again here; none elsewhere. */
  switches?: Pick<MacSwitches, "check">;
}

/** Reads what is on and off now, after every step had its say. */
export async function readSetUp(sources: SetUpSources): Promise<SetUp> {
  const config = await readConfigFile(sources.configPath);
  const app = parseAppConfig(config);
  const picked = pickedProviders(config);
  const leftOut = new Set<string>(app.agent.leftOut);
  const off: string[] = [];
  // Automation can't be read without macOS asking, so only the others are listed.
  for (const permission of sources.switches === undefined ? [] : macPermissions) {
    if (permission.id === "automation") continue;
    if ((await sources.switches?.check(permission.id)) === false) off.push(permission.name);
  }
  const name = app.conversation.userName;
  return {
    ...(name === "the user" ? {} : { name }),
    agents: sources.agents
      .filter((agent) => agent.ready && !leftOut.has(agent.id))
      .map((agent) => agent.label),
    ...(picked.speechToText === undefined ? {} : { hearing: picked.speechToText.title }),
    ...(picked.textToSpeech === undefined ? {} : { speaking: picked.textToSpeech.title }),
    approvalsOutLoud: app.conversation.spokenApprovals,
    routines: sources.routines,
    off,
  };
}

/**
 * The last screen: what is on, what is off and how to change each, then things to try that fit
 * what was picked. `problems` counts what the check before it found still wrong, and `findings`
 * are its lines, "! " before each problem.
 */
export function doneStep(
  p: Prompter,
  setUp: SetUp,
  options: {
    problems: number;
    findings: readonly string[];
    parts: string;
    /** How to run `varys` when the user's terminal has no such command yet. */
    command?: string;
  },
): void {
  const you = setUp.name === undefined ? "" : `, ${setUp.name}`;
  const { problems } = options;
  p.heading(
    problems === 0
      ? `Varys is ready${you}`
      : `Varys is set up${you}, but ${problems === 1 ? "one thing still needs" : `${problems} things still need`} fixing`,
  );
  // First, as every line below names `varys`.
  if (options.command !== undefined) p.note(options.command);
  if (problems > 0) {
    for (const line of options.findings) {
      if (line.startsWith("! ")) p.problem(line.slice(2));
      else p.say(line.trim(), "quiet");
    }
    p.say("`varys doctor` checks again once they're fixed.", "quiet");
  }

  if (setUp.agents.length > 0)
    p.done(`${listed(setUp.agents)} ${setUp.agents.length === 1 ? "has" : "have"} Varys`);
  else p.note("No agent has Varys yet. `varys setup agents` connects one.");
  if (setUp.hearing !== undefined && setUp.speaking !== undefined) {
    p.done(
      setUp.hearing === setUp.speaking
        ? `Hears you and speaks with ${setUp.hearing}`
        : `Hears you with ${setUp.hearing}, speaks with ${setUp.speaking}`,
    );
  }
  if (setUp.approvalsOutLoud) p.done("Asks you out loud before a chat does something risky");
  if (setUp.routines.length > 0) p.done(`Routines: ${listed(setUp.routines)}`);
  if (setUp.off.length > 0) {
    p.note(`Off: ${listed(setUp.off)}. \`varys setup permissions\` turns them on.`);
  }
  p.say(`To change one part: \`varys setup <part>\`, for ${options.parts}.`, "quiet");

  p.say("");
  p.say("Try saying:", "ink");
  for (const line of tries(setUp)) p.say(`  "${line}"`, "quiet");
  if (setUp.agents.length > 0) {
    p.say("Restart agent chats that are already open, so they pick Varys up.", "quiet");
  }
}

/** Things to say that fit what was picked: the user's own agent first. */
function tries(setUp: SetUp): string[] {
  const agent = setUp.agents[0];
  return [
    ...(agent === undefined
      ? []
      : [
          `Hey Varys, ask ${agent} to run the tests in my project.`,
          "Hey Varys, tell me when it's done.",
        ]),
    "Hey Varys, what's running right now?",
  ];
}

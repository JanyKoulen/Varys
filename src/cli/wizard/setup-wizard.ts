import type { ChildProcess } from "node:child_process";
import { rename } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ControlClient } from "../../control/control-client.js";
import { exists } from "../../core/files.js";
import type { Output } from "../../core/output.js";
import type { VarysPaths } from "../../core/paths.js";
import { findAgents } from "../../setup/agents.js";
import { readConfigFile } from "../../setup/config.js";
import { defaultAgentStatus, defaultCliCommand, doctor } from "../../setup/doctor.js";
import { checkServiceKey, type KeyCheck } from "../../setup/key-check.js";
import { hearingModels, type ModelInstaller, modelInstallers } from "../../setup/models.js";
import {
  addStarterRoutines,
  type BuildMacAudio,
  defaultExec,
  prepareHome,
  prepareMacAudio,
} from "../../setup/setup.js";
import type { ProviderKey } from "../../voice/provider.js";
import { stopStartedVarys } from "../stop-varys.js";
import { learnYou } from "./learn-you.js";
import { type SetupPart, setupParts } from "./parts.js";
import type { Prompter } from "./prompts.js";
import { type AgentsStepDependencies, agentsStep } from "./steps/agents.js";
import { downloads, finishDownloads, modelName } from "./steps/downloads.js";
import { findKeys, showFound } from "./steps/found.js";
import { hearingAndSpeakingStep } from "./steps/hearing-and-speaking.js";
import { nameStep } from "./steps/name.js";
import { type MacSwitches, permissionsStep } from "./steps/permissions.js";
import { routinesStep } from "./steps/routines.js";
import { welcomeStep } from "./steps/welcome.js";
import { type TryItDependencies, tryIt } from "./try-it.js";

export interface WizardDependencies {
  paths: VarysPaths;
  env: NodeJS.ProcessEnv;
  prompter: Prompter;
  userHome?: string;
  skillSource?: string;
  cliCommand?: string[];
  /** This copy of Varys, whose plugin Claude Code gets; by default, the one running. */
  packageRoot?: string;
  platform?: NodeJS.Platform;
  /** Builds the Mac's audio helper; by default, with the Mac's Swift compiler. */
  buildMacAudio?: BuildMacAudio;
  /** Reads and asks for the Mac's permission switches; macOS's own by default. */
  macSwitches?: MacSwitches;
  agentStatus?: (name: string) => Promise<{ ok: boolean; reason?: string }>;
  exec?: (command: string, args: string[]) => Promise<number | null>;
  installers?: (config: unknown, paths: VarysPaths) => Promise<ModelInstaller[]>;
  /** Checks a service's key, e.g. OpenAI's, as soon as it is pasted. */
  checkKey?: (service: ProviderKey, key: string) => Promise<KeyCheck>;
  /** Checks everything at the end; resolves with the number of problems. */
  verify?: (output: Output) => Promise<number>;
  /** The running Varys's own chat, which writes a routine from the user's words. */
  chat?: Pick<ControlClient, "typed">;
  /** Starts Varys afterwards and has the user try it; without it, setup ends at the checks. */
  tryIt?: TryItDependencies;
}

export interface WizardResult {
  code: number;
  /** The Varys the wizard started, still running, for the live view to keep. */
  varys?: ChildProcess;
}
/** A folder in the user's home as ~/…, the way they'd type it. */
function shortPath(folder: string, userHome: string): string {
  return folder.startsWith(`${userHome}/`) ? `~/${folder.slice(userHome.length + 1)}` : folder;
}

/**
 * The first-run setup in the terminal: checks the computer, then asks only what it can't find
 * out (which agents get Varys, how Varys hears and speaks, a key for a service picked, the
 * user's name), downloading the models meanwhile. Esc skips a question; running it again keeps
 * what's there.
 */
export async function runSetupWizard(deps: WizardDependencies): Promise<WizardResult> {
  // Setup stopped part way, e.g. with Ctrl+C, stops its downloads too: hundreds of megabytes
  // still coming would keep `varys` from giving the terminal back.
  const stopping = new AbortController();
  try {
    return await runSteps(deps, stopping.signal);
  } catch (error) {
    stopping.abort();
    throw error;
  }
}

/** What the agents step needs, from the wizard's own dependencies or their defaults. */
function agentsDependencies(deps: WizardDependencies): AgentsStepDependencies {
  const { paths, env } = deps;
  return {
    paths,
    env,
    userHome: deps.userHome ?? homedir(),
    cli: deps.cliCommand ?? defaultCliCommand(),
    status: deps.agentStatus ?? defaultAgentStatus(paths),
    exec: deps.exec ?? defaultExec,
    ...(deps.skillSource === undefined ? {} : { skillSource: deps.skillSource }),
    ...(deps.packageRoot === undefined ? {} : { packageRoot: deps.packageRoot }),
    ...(deps.platform === undefined ? {} : { platform: deps.platform }),
  };
}

/**
 * `varys setup <part>`: one part of setup on its own, to change one thing, then out. Resolves
 * with the exit code.
 */
export async function runSetupPart(deps: WizardDependencies, part: SetupPart): Promise<number> {
  const { paths, env, prompter: p } = deps;
  const checkKey =
    deps.checkKey ?? ((service: ProviderKey, key: string) => checkServiceKey(service, key));
  const installers = deps.installers ?? modelInstallers;
  const stopping = new AbortController();
  try {
    await prepareHome(paths, "openai", "claude-code", () => {});
    p.intro(setupParts[part]);
    let missing = 0;
    switch (part) {
      case "voice": {
        await hearingAndSpeakingStep(p, {
          configPath: paths.config,
          modelsDir: paths.models,
          env,
          checkKey,
        });
        // What the new pick hears and speaks with, downloaded before setup ends.
        const download = downloads(p, stopping.signal);
        const config = await readConfigFile(paths.config);
        download.add((await installers(config, paths)).filter((model) => !model.background));
        missing = (await finishDownloads(p, download)).length;
        break;
      }
      case "agents":
        await agentsStep(p, agentsDependencies(deps));
        break;
      case "name":
        await nameStep(p, paths.config);
        break;
      case "routines":
        await routinesStep(p, {
          folder: paths.routines,
          ...(deps.chat === undefined ? {} : { client: deps.chat }),
        });
        break;
      case "permissions":
        await permissionsStep(p, {
          env,
          configPath: paths.config,
          ...(deps.platform === undefined ? {} : { platform: deps.platform }),
          ...(deps.macSwitches === undefined ? {} : { switches: deps.macSwitches }),
        });
        break;
    }
    if (missing > 0) {
      p.outro(
        "Saved, but a download didn't finish. `varys setup " + part + "` tries again.",
        "work",
      );
      return 1;
    }
    p.outro(
      part === "permissions" || part === "routines"
        ? "Done."
        : "Saved. A running Varys uses it once it starts again.",
    );
    return 0;
  } catch (error) {
    stopping.abort();
    throw error;
  }
}

async function runSteps(deps: WizardDependencies, signal: AbortSignal): Promise<WizardResult> {
  const { paths, env, prompter: p } = deps;
  const mac = (deps.platform ?? process.platform) === "darwin";
  // The Mac's permissions are a step of their own, after the downloads.
  const steps = (deps.tryIt === undefined ? 6 : 10) + (mac ? 1 : 0);
  const step = (n: number) => `step ${n} of ${steps}`;
  const userHome = deps.userHome ?? homedir();
  const cli = deps.cliCommand ?? defaultCliCommand();
  const status = deps.agentStatus ?? defaultAgentStatus(paths);
  const installers = deps.installers ?? modelInstallers;
  const checkKey =
    deps.checkKey ?? ((service: ProviderKey, key: string) => checkServiceKey(service, key));
  const quiet = () => {};

  // Nothing hidden: before it connects or downloads anything, setup says what it asks and does.
  const before = await exists(paths.config);
  let config = await prepareHome(paths, "openai", "claude-code", quiet);
  const needed = async () =>
    (await installers(config, paths)).filter((installer) => !installer.background);
  let first = await needed();
  const megabytes = Math.round(first.reduce((sum, installer) => sum + installer.bytes, 0) / 1e6);
  const pace = await welcomeStep(
    p,
    { megabytes, agentFolder: shortPath(paths.agent, userHome), mac, tryIt: !!deps.tryIt, before },
    async () => {
      // Set aside, not deleted: the user can take a setting back from it.
      const aside = join(dirname(paths.config), "config-before-start-over.json");
      await rename(paths.config, aside);
      config = await prepareHome(paths, "openai", "claude-code", quiet);
      first = await needed();
      return shortPath(aside, userHome);
    },
  );

  // 1. What can be found out without asking.
  p.heading("Found on this computer", step(1));
  const download = downloads(p, signal);
  download.add(first);
  // On a Mac, the helper for its own microphone and speakers builds meanwhile.
  let macAudioBuilt = false;
  const macAudio = prepareMacAudio(paths, config, {
    log: quiet,
    platform: deps.platform ?? process.platform,
    ...(deps.buildMacAudio === undefined ? {} : { build: deps.buildMacAudio }),
  }).finally(() => {
    macAudioBuilt = true;
  });

  const agents = await findAgents({
    userHome,
    status,
    ...(deps.platform === undefined ? {} : { platform: deps.platform }),
  });
  showFound(p, agents, findKeys(config, env));
  await addStarterRoutines(paths, quiet);
  p.done("Started downloading what hears and sees you, in the background");

  // 2. Which of the user's agents get Varys.
  await agentsStep(p, agentsDependencies(deps), {
    step: step(2),
    quick: pace !== "custom",
    found: agents,
  });

  // 3. How Varys hears and speaks.
  await hearingAndSpeakingStep(
    p,
    { configPath: paths.config, modelsDir: paths.models, env, checkKey },
    { step: step(3), quick: pace !== "custom" },
  );
  config = await readConfigFile(paths.config);
  download.add((await installers(config, paths)).filter((installer) => !installer.background));

  // 4. The user's name.
  const name = await nameStep(p, paths.config, { step: step(4), ask: pace !== "keep" });

  // 5. Finish the downloads and check it all.
  p.heading("Finishing up", step(5));
  const failures = await finishDownloads(p, download);
  const hearing = hearingModels(config);
  const hears = !failures.some(({ installer }) => hearing.includes(modelName(installer)));
  if (!macAudioBuilt) p.say("Building the Mac audio helper (about half a minute)…", "quiet");
  const helper = await macAudio;
  if (helper?.ok === true) {
    p.done("Varys hears and speaks through this Mac's own microphone and speakers");
  } else if (helper !== undefined) {
    p.note(
      `Varys uses the console page in Chrome for sound until the Mac audio helper builds (${helper.reason}).`,
    );
  }
  // On a Mac, what macOS lets Varys and its chats use.
  if (mac) {
    await permissionsStep(
      p,
      {
        env,
        configPath: paths.config,
        platform: "darwin",
        ...(helper?.ok === true ? { helper: helper.path } : {}),
        ...(deps.macSwitches === undefined ? {} : { switches: deps.macSwitches }),
      },
      { step: step(6) },
    );
  }
  const found: string[] = [];
  const check: Output = { out: quiet, err: (line) => found.push(line) };
  const problems = await (
    deps.verify ??
    ((output: Output) =>
      doctor({ paths, output, env, userHome, cliCommand: cli, agentStatus: status }))
  )(check);
  if (problems === 0) {
    p.done("Checked everything: it all works");
  } else {
    for (const line of found) {
      if (line.startsWith("! ")) p.problem(line.slice(2));
      else p.say(line.trim(), "quiet");
    }
  }

  const code = problems === 0 ? 0 : 1;
  // Setup goes on past a problem, so the end says whether one is still there.
  const setUp = () =>
    problems === 0
      ? p.outro("Varys is set up.")
      : p.outro(
          `Varys is set up, but ${problems === 1 ? "one thing still needs" : `${problems} things still need`} fixing: the lines marked ! above. \`varys doctor\` checks again.`,
          "work",
        );
  if (deps.tryIt === undefined) {
    await routinesStep(p, { folder: paths.routines }, { step: step(steps), ask: pace !== "keep" });
    p.say("");
    p.say(
      "New Claude Code sessions can now reach you out loud through Varys. Restart the ones that are open.",
    );
    p.say("Run `varys` to start it and see what it's doing.");
    setUp();
    return { code };
  }

  // When setup stops part way, e.g. on Ctrl+C, the Varys it started stops too: left running, it
  // would run on out of sight and keep `varys` from giving the terminal back.
  const given = deps.tryIt;
  let started: ChildProcess | undefined;
  const trying = {
    ...given,
    startVarys: () => {
      started = given.startVarys();
      return started;
    },
  };
  try {
    const varys = await tryIt(p, trying, {
      ...(name === undefined ? {} : { name }),
      step,
      first: mac ? 7 : 6,
      hears,
      quick: pace !== "custom",
    });
    await learnYou(p, trying.client, { step: step(steps - 1) });
    await routinesStep(
      p,
      {
        folder: paths.routines,
        ...(varys === undefined || deps.chat === undefined ? {} : { client: deps.chat }),
      },
      { step: step(steps), ask: pace !== "keep" },
    );
    p.say("");
    p.say("Things to try out loud:", "ink");
    p.say('  "Hey Varys, what\'s the weather like today?"', "quiet");
    p.say('  "Hey Varys, tell me when someone rings the doorbell."', "quiet");
    p.say('  "Hey Varys, what\'s running?"', "quiet");
    p.say(
      "New Claude Code sessions can reach you out loud through Varys now; restart the ones that are open. When a session asks to do something risky, Varys asks you out loud too.",
    );
    if (varys !== undefined) {
      await p.enter("Press Enter for the live view. Varys keeps running there.");
    }
    setUp();
    return { code, ...(varys === undefined ? {} : { varys }) };
  } catch (error) {
    if (started !== undefined && started.exitCode === null) {
      await stopStartedVarys(started, given.client);
    }
    throw error;
  }
}

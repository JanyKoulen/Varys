import type { ChildProcess } from "node:child_process";
import { rename } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import { KNOWN_DEVICES_FILE } from "../../app/new-devices.js";
import type { ControlClient } from "../../control/control-client.js";
import { defined } from "../../core/defined.js";
import { exists } from "../../core/files.js";
import type { Output } from "../../core/output.js";
import type { VarysPaths } from "../../core/paths.js";
import { profileFileName } from "../../memory/profile.js";
import { type CastDevice, findCastDevices } from "../../sensors/cast-discovery.js";
import { type AgentCheck, findAgents } from "../../setup/agents.js";
import { type CodexTurn, settleCodexModel } from "../../setup/codex-model.js";
import { parseAppConfig, readConfigFile } from "../../setup/config.js";
import { defaultAgentStatus, defaultCliCommand, doctor } from "../../setup/doctor.js";
import {
  findInstallation,
  type MissingCommand,
  missingVarysCommand,
} from "../../setup/installation.js";
import { checkServiceKey, type KeyCheck } from "../../setup/key-check.js";
import { hearingModels, type ModelInstaller, modelInstallers } from "../../setup/models.js";
import { type Exec, packageRoot } from "../../setup/plugin.js";
import {
  addStarterRoutines,
  type BuildMacAudio,
  type BuildWindowsAudio,
  defaultExec,
  prepareAudioHelper,
  prepareHome,
} from "../../setup/setup.js";
import { faceFileName, faceProgress } from "../../vision/your-face.js";
import type { ProviderKey } from "../../voice/provider.js";
import { voiceFileName, voiceProgress } from "../../voice/your-voice.js";
import { stopStartedVarys } from "../stop-varys.js";
import { markSetupFinished, markSetupUnfinished, setUpBefore } from "./first-run.js";
import { learnYou } from "./learn-you.js";
import { partNames, type SetupPart, setupParts } from "./parts.js";
import type { Prompter } from "./prompts.js";
import { type AgentsStepDependencies, agentsStep } from "./steps/agents.js";
import { doneStep, readSetUp } from "./steps/done.js";
import { downloads, finishDownloads, modelName } from "./steps/downloads.js";
import { findKeys, showFound } from "./steps/found.js";
import { getToKnowYouStep } from "./steps/get-to-know-you.js";
import { hearingAndSpeakingStep } from "./steps/hearing-and-speaking.js";
import { nameStep } from "./steps/name.js";
import { type MacSwitches, permissionsStep, realSwitches } from "./steps/permissions.js";
import { routinesStep } from "./steps/routines.js";
import { type SoundCheckDependencies, soundCheckAlone } from "./steps/sound-check.js";
import { speakersStep } from "./steps/speakers.js";
import { welcomeStep } from "./steps/welcome.js";
import { type TryItDependencies, tryIt } from "./try-it.js";

// The first-run setup in the terminal, step by step: each question is a file in steps/, drawn with
// prompts.ts, and parts.ts lets `varys setup <part>` run one of them alone. The work itself
// (folders, config.json, models, hooks) is done by src/setup; this file only asks and shows.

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
  /** Builds the Windows audio helper; by default, with the C# compiler that comes with Windows. */
  buildWindowsAudio?: BuildWindowsAudio;
  /** Finds the speakers and TVs on the network; tests pass their own. */
  findSpeakers?: () => Promise<CastDevice[]>;
  /** Reads and asks for the Mac's permission switches; macOS's own by default. */
  macSwitches?: MacSwitches;
  agentStatus?: AgentCheck;
  exec?: Exec;
  /** Tries one short Codex turn and settles its model; by default, with the real Codex. */
  settleCodex?: () => Promise<CodexTurn>;
  installers?: (config: unknown, paths: VarysPaths) => Promise<ModelInstaller[]>;
  /** Checks a service's key, e.g. OpenAI's, as soon as it is pasted. */
  checkKey?: (service: ProviderKey, key: string) => Promise<KeyCheck>;
  /** Checks everything at the end; resolves with the number of problems. */
  verify?: (output: Output) => Promise<number>;
  /**
   * The running Varys: its own chat writes a routine from the user's words, and it asks the
   * user's questions out loud.
   */
  chat?: Pick<ControlClient, "typed" | "ask" | "watch">;
  /** Starts Varys afterwards and has the user try it; without it, setup ends at the checks. */
  tryIt?: TryItDependencies;
  /** The running Varys, for `varys setup sound`. */
  sound?: SoundCheckDependencies;
  /** Why the user's terminal has no `varys` command, if it has none; found out by default. */
  varysCommand?: () => Promise<MissingCommand | undefined>;
}

/** What the last screen says when the user's terminal has no `varys` command to type. */
function commandNote(
  missing: MissingCommand | undefined,
  root: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (missing === "new terminal") {
    return "Open a new terminal for the `varys` command: this one started before it was on the PATH.";
  }
  if (missing !== "clone") return undefined;
  const add = platform === "win32" ? "install.cmd" : "./install.sh";
  return `This terminal has no \`varys\` command: type \`npx varys\` in ${root} wherever this says \`varys\`, or run ${add} there to add the command.`;
}

export interface WizardResult {
  code: number;
  /** The Varys the wizard started, still running, for the live view to keep. */
  varys?: ChildProcess;
}
/** A folder in the user's home as ~/… (~\… on Windows), the way they'd type it. */
function shortPath(folder: string, userHome: string): string {
  return folder.startsWith(`${userHome}${sep}`)
    ? join("~", folder.slice(userHome.length + 1))
    : folder;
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
    const result = await runSteps(deps, stopping.signal);
    await markSetupFinished(deps.paths);
    return result;
  } catch (error) {
    stopping.abort();
    throw error;
  }
}

/**
 * `<name>.json` in `folder`, or `<name>-2.json` and so on when that is taken: starting over a
 * second time keeps the settings set aside the first time.
 */
async function freeName(folder: string, name: string): Promise<string> {
  for (let count = 1; ; count++) {
    const path = join(folder, `${name}${count === 1 ? "" : `-${count}`}.json`);
    if (!(await exists(path))) return path;
  }
}

/** What the agents step needs, from the wizard's own dependencies or their defaults. */
function agentsDependencies(deps: WizardDependencies): AgentsStepDependencies {
  const { paths, env } = deps;
  const userHome = deps.userHome ?? homedir();
  return {
    paths,
    env,
    userHome,
    cli: deps.cliCommand ?? defaultCliCommand(),
    status: deps.agentStatus ?? defaultAgentStatus(paths),
    exec: deps.exec ?? defaultExec,
    settleCodex: deps.settleCodex ?? (() => settleCodexModel({ paths, env, userHome })),
    skillSource: deps.skillSource,
    packageRoot: deps.packageRoot,
    platform: deps.platform,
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
    const fresh = !(await exists(paths.config));
    await prepareHome(paths, {}, () => {});
    // One part isn't all of setup: `varys` alone still offers the rest.
    if (fresh) await markSetupUnfinished(paths);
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
          client: deps.chat,
        });
        break;
      case "sound": {
        const saved = parseAppConfig(await readConfigFile(paths.config)).conversation.userName;
        const name = saved === "the user" ? undefined : saved;
        if (deps.sound === undefined || !(await soundCheckAlone(p, deps.sound, name))) {
          p.outro("Varys isn't running. Start it with `varys start`, then try again.", "work");
          return 1;
        }
        break;
      }
      case "permissions":
        await permissionsStep(p, {
          env,
          configPath: paths.config,
          platform: deps.platform,
          switches: deps.macSwitches,
        });
        break;
    }
    if (missing > 0) {
      p.outro(`Saved, but a download didn't finish. \`varys setup ${part}\` tries again.`, "work");
      return 1;
    }
    p.outro(
      part === "permissions" || part === "routines" || part === "sound"
        ? "Done."
        : "Saved. A running Varys uses it once it starts again.",
    );
    return 0;
  } catch (error) {
    stopping.abort();
    throw error;
  }
}

/** The steps of the whole setup, in the order they run. */
type SetupStep =
  | "found"
  | "agents"
  | "voice"
  | "name"
  | "finish"
  | "permissions"
  | "start"
  | "sound"
  | "camera"
  | "learn"
  | "routines"
  | "know-you";

async function runSteps(deps: WizardDependencies, signal: AbortSignal): Promise<WizardResult> {
  const { paths, env, prompter: p } = deps;
  const mac = (deps.platform ?? process.platform) === "darwin";
  // Every step in order, for "step 3 of 10": a step added here is numbered everywhere.
  const plan: SetupStep[] = [
    "found",
    "agents",
    "voice",
    "name",
    "finish",
    ...(mac ? (["permissions"] as const) : []),
    ...(deps.tryIt === undefined ? [] : (["start", "sound", "camera", "learn"] as const)),
    "routines",
    "know-you",
  ];
  const step = (id: SetupStep) => `step ${plan.indexOf(id) + 1} of ${plan.length}`;
  const userHome = deps.userHome ?? homedir();
  const cli = deps.cliCommand ?? defaultCliCommand();
  const status = deps.agentStatus ?? defaultAgentStatus(paths);
  const installers = deps.installers ?? modelInstallers;
  const checkKey =
    deps.checkKey ?? ((service: ProviderKey, key: string) => checkServiceKey(service, key));
  const quiet = () => {};

  // Nothing hidden: before it connects or downloads anything, setup says what it asks and does.
  const before = await setUpBefore(paths);
  let config = await prepareHome(paths, {}, quiet);
  // Stopped before its end, e.g. with Ctrl+C on the first screen, setup counts as not done yet.
  if (!before) await markSetupUnfinished(paths);
  const needed = async () =>
    (await installers(config, paths)).filter((installer) => !installer.background);
  let first = await needed();
  const megabytes = Math.round(first.reduce((sum, installer) => sum + installer.bytes, 0) / 1e6);
  const pace = await welcomeStep(
    p,
    { megabytes, agentFolder: shortPath(paths.agent, userHome), mac, tryIt: !!deps.tryIt, before },
    async () => {
      // Set aside, not deleted: the user can take a setting back from it.
      const aside = await freeName(dirname(paths.config), "config-before-start-over");
      await rename(paths.config, aside);
      config = await prepareHome(paths, {}, quiet);
      await markSetupUnfinished(paths);
      first = await needed();
      return shortPath(aside, userHome);
    },
  );

  // 1. What can be found out without asking.
  p.heading("Found on this computer", step("found"));
  const download = downloads(p, signal);
  download.add(first);
  // On a Mac or Windows, the helper for the computer's own microphone and speakers builds
  // meanwhile, so the first start doesn't wait for it.
  let audioHelperBuilt = false;
  const audioHelper = prepareAudioHelper(paths, config, {
    log: quiet,
    platform: deps.platform ?? process.platform,
    buildMac: deps.buildMacAudio,
    buildWindows: deps.buildWindowsAudio,
  }).finally(() => {
    audioHelperBuilt = true;
  });

  // The speakers and TVs on the Wi-Fi are looked for meanwhile.
  const speakers = (deps.findSpeakers ?? (() => findCastDevices()))().catch(() => []);
  const agents = await findAgents({
    userHome,
    status,
    platform: deps.platform,
  });
  showFound(p, agents, findKeys(config, env));
  await addStarterRoutines(paths, quiet);
  p.done("Started downloading what hears and sees you, in the background");

  // 2. Which of the user's agents get Varys.
  const codexTurn = await agentsStep(p, agentsDependencies(deps), {
    step: step("agents"),
    quick: pace !== "custom",
    found: agents,
  });

  // 3. How Varys hears and speaks.
  await hearingAndSpeakingStep(
    p,
    { configPath: paths.config, modelsDir: paths.models, env, checkKey },
    { step: step("voice"), quick: pace !== "custom" },
  );
  config = await readConfigFile(paths.config);
  download.add((await installers(config, paths)).filter((installer) => !installer.background));

  // Which of the speakers and TVs on the Wi-Fi Varys talks through, part of how it speaks.
  await speakersStep(
    p,
    {
      configPath: paths.config,
      knownFile: join(paths.home, KNOWN_DEVICES_FILE),
      find: () => speakers,
    },
    { ask: pace !== "keep" },
  );

  // 4. The user's name.
  const name = await nameStep(p, paths.config, { step: step("name"), ask: pace !== "keep" });

  // 5. Finish the downloads and check it all.
  p.heading("Finishing up", step("finish"));
  const failures = await finishDownloads(p, download);
  const hearing = hearingModels(config);
  const hears = !failures.some(({ installer }) => hearing.includes(modelName(installer)));
  const [helperName, computer, buildTime] = mac
    ? ["Mac audio helper", "this Mac", "about half a minute"]
    : ["Windows audio helper", "this computer", "a few seconds"];
  if (!audioHelperBuilt) p.say(`Building the ${helperName} (${buildTime})…`, "quiet");
  const helper = await audioHelper;
  if (helper?.ok === true) {
    p.done(`Varys hears and speaks through ${computer}'s own microphone and speakers`);
  } else if (helper !== undefined) {
    p.note(
      `Varys uses the console page in Chrome for sound until the ${helperName} builds (${helper.reason}).`,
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
        switches: deps.macSwitches,
      },
      { step: step("permissions") },
    );
  }
  // Checked once everything is in place; what it finds is shown on the last screen.
  const findings: string[] = [];
  const check: Output = { out: quiet, err: (line) => findings.push(line) };
  const problems = await (
    deps.verify ??
    ((output: Output) =>
      doctor({
        paths,
        output,
        env,
        userHome,
        cliCommand: cli,
        agentStatus: status,
        ...defined({ codexTurn }),
      }))
  )(check);

  const code = problems === 0 ? 0 : 1;
  const platform = deps.platform ?? process.platform;
  const root = deps.packageRoot ?? packageRoot();
  const missing = await (
    deps.varysCommand ??
    (async () =>
      missingVarysCommand(await findInstallation(paths.home, { root, env }), env, platform))
  )();
  const command = commandNote(missing, shortPath(root, userHome), platform);
  // The last screen: what is on and off now, and how to change each.
  const finish = async (routines: readonly string[]) =>
    doneStep(
      p,
      await readSetUp({
        configPath: paths.config,
        agents,
        routines,
        ...(mac ? { switches: deps.macSwitches ?? realSwitches } : {}),
      }),
      { problems, findings, parts: partNames(), command },
    );
  const tone = problems === 0 ? "good" : "work";
  if (deps.tryIt === undefined) {
    const routines = await routinesStep(
      p,
      { folder: paths.routines },
      { step: step("routines"), ask: pace !== "keep" },
    );
    await getToKnowYouStep(
      p,
      { profileFile: join(paths.memory, profileFileName), name },
      { step: step("know-you"), ask: pace !== "keep" },
    );
    await finish(routines);
    p.outro("Run `varys` to start it and see what it's doing.", tone);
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
      name,
      steps: { start: step("start"), sound: step("sound"), camera: step("camera") },
      hears,
      quick: pace !== "custom",
    });
    // Keep changes nothing: a voice or face Varys knows stays as it is.
    const known =
      pace === "keep"
        ? {
            voice: (await voiceProgress(join(paths.home, voiceFileName))).ready,
            face: (await faceProgress(join(paths.home, faceFileName))).ready,
          }
        : {};
    await learnYou(p, trying.client, { step: step("learn"), known });
    const routines = await routinesStep(
      p,
      {
        folder: paths.routines,
        ...(varys === undefined || deps.chat === undefined ? {} : { client: deps.chat }),
      },
      { step: step("routines"), ask: pace !== "keep" },
    );
    await getToKnowYouStep(
      p,
      {
        profileFile: join(paths.memory, profileFileName),
        name,
        ...(varys === undefined || deps.chat === undefined ? {} : { client: deps.chat }),
      },
      { step: step("know-you"), ask: pace !== "keep" },
    );
    await finish(routines);
    if (varys === undefined) {
      p.outro("Run `varys` to start it and see what it's doing.", tone);
    } else {
      await p.enter("Press Enter for the live view. Varys keeps running there.");
      p.outro("Opening the live view.", tone);
    }
    return { code, varys };
  } catch (error) {
    if (started !== undefined && started.exitCode === null) {
      await stopStartedVarys(started, given.client);
    }
    throw error;
  }
}

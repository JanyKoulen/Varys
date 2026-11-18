import type { ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import type { Output } from "../../core/output.js";
import type { VarysPaths } from "../../core/paths.js";
import { errorMessage } from "../../core/unknown.js";
import { connectAgents, findAgents } from "../../setup/agents.js";
import { parseAppConfig, readConfigFile, saveUserName } from "../../setup/config.js";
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
import { type MacSwitches, macPermissionsStep } from "./mac-permissions.js";
import { type Prompter, skipped } from "./prompts.js";
import { hearingAndSpeakingStep } from "./steps/hearing-and-speaking.js";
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
  /** Starts Varys afterwards and has the user try it; without it, setup ends at the checks. */
  tryIt?: TryItDependencies;
}

export interface WizardResult {
  code: number;
  /** The Varys the wizard started, still running, for the live view to keep. */
  varys?: ChildProcess;
}
/** A download that didn't finish, and why. */
interface FailedDownload {
  installer: ModelInstaller;
  reason: string;
}

/**
 * Downloads models one after another in the background, keeping count for a progress bar, until
 * `signal` aborts.
 */
function downloads(say: Prompter, signal: AbortSignal) {
  const queued: ModelInstaller[] = [];
  let failed: FailedDownload[] = [];
  let total = 0;
  let finished = 0;
  let current = 0;
  let onProgress = () => {};
  let running: Promise<void> = Promise.resolve();
  const run = (installer: ModelInstaller) => {
    total += installer.bytes;
    running = running.then(async () => {
      try {
        if (!(await installer.installed())) {
          await installer.install((received) => {
            current = received;
            onProgress();
          }, signal);
        }
      } catch (error) {
        failed.push({ installer, reason: errorMessage(error) });
      }
      current = 0;
      finished += installer.bytes;
      onProgress();
    });
  };
  return {
    add(installers: ModelInstaller[]) {
      for (const installer of installers) {
        if (queued.some((known) => known.label === installer.label)) continue;
        queued.push(installer);
        run(installer);
      }
    },
    /** Downloads again what didn't finish. */
    retry() {
      const again = failed;
      failed = [];
      total = 0;
      finished = 0;
      for (const { installer } of again) run(installer);
    },
    /** Shows a progress bar until every download is done; resolves with what failed. */
    async wait(label: string): Promise<FailedDownload[]> {
      if (finished < total) {
        const bar = say.progress(label);
        onProgress = () => bar.update(Math.min(total, finished + current), total);
        onProgress();
        await running;
        if (failed.length === 0) {
          bar.end(`Downloaded what hears and sees you (${Math.round(total / 1e6)} MB)`);
        } else {
          bar.end("Some downloads didn't finish", false);
        }
      } else {
        await running;
      }
      return failed;
    },
  };
}

/** A folder in the user's home as ~/…, the way they'd type it. */
function shortPath(folder: string, userHome: string): string {
  return folder.startsWith(`${userHome}/`) ? `~/${folder.slice(userHome.length + 1)}` : folder;
}

/** "wake word (wake-word)" → "wake word". */
const modelName = (installer: ModelInstaller) => installer.label.replace(/ \(.*\)$/, "");

/** Says which downloads failed and why, grouped by reason: usually one for all. */
function showFailures(p: Prompter, failures: FailedDownload[]): void {
  const reasons = new Map<string, string[]>();
  for (const { installer, reason } of failures) {
    reasons.set(reason, [...(reasons.get(reason) ?? []), modelName(installer)]);
  }
  for (const [reason, names] of reasons) {
    const end = /[.?!]$/.test(reason) ? "" : ".";
    const unique = [...new Set(names)];
    const listed =
      unique.length === 1
        ? unique.join("")
        : `${unique.slice(0, -1).join(", ")} and ${unique.at(-1)}`;
    p.problem(`Couldn't download the ${listed}: ${reason}${end}`);
  }
}

/**
 * The first-run setup in the terminal: checks the computer and connects Claude Code without
 * asking, then asks only what it can't find out (how Varys hears and speaks, a key for a service
 * picked, the user's name), downloading the models meanwhile. Esc skips a question; running it again keeps what's there.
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

async function runSteps(deps: WizardDependencies, signal: AbortSignal): Promise<WizardResult> {
  const { paths, env, prompter: p } = deps;
  const mac = (deps.platform ?? process.platform) === "darwin";
  // The Mac's permissions are a step of their own, after the downloads.
  const steps = (deps.tryIt === undefined ? 4 : 7) + (mac ? 1 : 0);
  const step = (n: number) => `step ${n} of ${steps}`;
  const userHome = deps.userHome ?? homedir();
  const cli = deps.cliCommand ?? defaultCliCommand();
  const status = deps.agentStatus ?? defaultAgentStatus(paths);
  const exec = deps.exec ?? defaultExec;
  const installers = deps.installers ?? modelInstallers;
  const checkKey =
    deps.checkKey ?? ((service: ProviderKey, key: string) => checkServiceKey(service, key));
  const quiet = () => {};

  // Nothing hidden: before it connects or downloads anything, setup says what it asks and does.
  let config = await prepareHome(paths, "openai", "claude-code", quiet);
  const first = (await installers(config, paths)).filter((installer) => !installer.background);
  const megabytes = Math.round(first.reduce((sum, installer) => sum + installer.bytes, 0) / 1e6);
  p.intro("eyes, ears and a voice for your coding agent");
  p.say(
    deps.tryIt === undefined
      ? "Setup asks three things: how Varys hears you and speaks, a key if you pick a service that needs one, and your name. About two minutes."
      : "Setup asks three things: how Varys hears you and speaks, a key if you pick a service that needs one, and your name. Then it starts Varys so you can say hi. A few minutes.",
  );
  p.say("While you answer, it:", "quiet");
  p.say("· adds the Varys plugin to Claude Code, so its chats can talk to you out loud", "quiet");
  p.say(
    `· keeps your routines and Varys's chats in ${shortPath(paths.agent, userHome)}, a folder you can open`,
    "quiet",
  );
  if (megabytes > 0) {
    p.say(
      `· downloads ${megabytes} MB so Varys can hear "Hey Varys" and see you on this computer`,
      "quiet",
    );
  }
  if (mac) p.say("· asks what Varys's chats may do in your Mac's apps", "quiet");
  p.say("Esc skips a question, Ctrl+C stops. Running setup again keeps what you set.", "quiet");

  // 1. What can be found out without asking.
  p.heading("Checking this computer", step(1));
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

  const find = () =>
    findAgents({
      userHome,
      status,
      ...(deps.platform === undefined ? {} : { platform: deps.platform }),
    });
  let agents = await find();
  const claude = () => agents.find((agent) => agent.id === "claude-code");
  while (claude()?.ready === false) {
    p.problem(
      `Claude Code isn't ready: ${claude()?.reason ?? "not found"}.`,
      "Install it from https://code.claude.com, then run `claude` once and sign in.",
    );
    if (!(await p.enter("Press Enter to check again, or Esc to go on without it."))) break;
    agents = await find();
  }
  const ready = agents.filter((agent) => agent.ready);
  if (ready.length > 0) {
    const connected = await connectAgents({
      agents: ready.map((agent) => agent.id),
      paths,
      env,
      userHome,
      exec,
      cli,
      say: quiet,
      ...(deps.skillSource === undefined ? {} : { skillSource: deps.skillSource }),
      ...(deps.packageRoot === undefined ? {} : { packageRoot: deps.packageRoot }),
      ...(deps.platform === undefined ? {} : { platform: deps.platform }),
    });
    for (const { id, label } of ready) {
      if (connected.agents[id] === true) {
        p.done(
          `${label} is connected: its chats can talk to you out loud through Varys${id === "claude-code" && connected.plugin ? " (the Varys plugin)" : ""}`,
        );
      } else {
        p.problem(
          `${label} is ready, but connecting it to Varys didn't fully work.`,
          "Run `varys doctor` after setup to see what's missing.",
        );
      }
    }
  }
  await addStarterRoutines(paths, quiet);
  p.done("Started downloading what hears and sees you, in the background");

  // 2. How Varys hears and speaks.
  await hearingAndSpeakingStep(
    p,
    { configPath: paths.config, modelsDir: paths.models, env, checkKey },
    { step: step(2) },
  );
  config = await readConfigFile(paths.config);
  download.add((await installers(config, paths)).filter((installer) => !installer.background));

  // 3. The user's name.
  p.heading("What should Varys call you?", step(3));
  const known = parseAppConfig(config).conversation.userName;
  const answered = await p.text("Your name:", known === "the user" ? undefined : known);
  const name = answered === skipped ? undefined : answered;
  if (name !== undefined && name.length <= 60) {
    await saveUserName(paths.config, name);
    p.done(`Varys will call you ${name}`);
  } else {
    p.note('Varys will just say "you".');
  }

  // 4. Finish the downloads and check it all.
  p.heading("Finishing up", step(4));
  // A model that didn't download is tried again while the user wants; one still missing shows
  // up in the check below, with how to get it.
  let failures = await download.wait("Downloading what hears and sees you");
  while (failures.length > 0) {
    showFailures(p, failures);
    if (!(await p.enter("Press Enter to try again, or Esc to go on without them."))) break;
    download.retry();
    failures = await download.wait("Downloading again");
  }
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
  // On a Mac, what macOS lets Varys's chats do in other apps.
  if (mac) {
    p.heading("What may Varys do on this Mac?", step(5));
    await macPermissionsStep(p, env, deps.macSwitches);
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
      first: mac ? 6 : 5,
      hears,
    });
    await learnYou(p, trying.client, { step: step(steps) });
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

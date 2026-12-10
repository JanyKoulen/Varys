import { builtInAgents, noAgentId } from "../../../agents/kinds.js";
import type { VarysPaths } from "../../../core/paths.js";
import { recordOrEmpty } from "../../../core/unknown.js";
import { listed } from "../../../core/words.js";
import {
  type AgentCheck,
  type ConnectableAgent,
  connectAgents,
  disconnectAgents,
  type FoundAgent,
  findAgents,
} from "../../../setup/agents.js";
import { type CodexTurn, codexTurnNews, codexTurnProblem } from "../../../setup/codex-model.js";
import {
  leftOutAgents,
  readConfigFile,
  saveDefaultAgent,
  saveLeftOutAgents,
} from "../../../setup/config.js";
import type { Exec } from "../../../setup/plugin.js";
import { type Choice, type Prompter, skipped } from "../prompts.js";

export interface AgentsStepDependencies {
  paths: VarysPaths;
  env: NodeJS.ProcessEnv;
  userHome: string;
  /** How agents run this copy of Varys: the node binary and the entry point. */
  cli: string[];
  status: AgentCheck;
  exec: Exec;
  /**
   * Tries one short Codex turn on the model Varys runs it on, and picks another the account
   * offers when it refuses that one.
   */
  settleCodex: () => Promise<CodexTurn>;
  skillSource?: string;
  packageRoot?: string;
  platform?: NodeJS.Platform;
}

export interface AgentsStepOptions {
  step?: string;
  /** Quick setup: every agent ready gets Varys, but those the user left out before, unasked. */
  quick?: boolean;
  /** The agents setup already found, so they aren't asked again. */
  found?: readonly FoundAgent[];
}

/**
 * The step where the user picks which of their coding agents get Varys. Every agent setup knows
 * is listed: those on this computer ticked, unless the user left them out before, and those
 * missing greyed out with why. The ticked ones are connected, and an unticked one has Varys
 * taken out again and stays out on the next setup. Resolves with what a test turn in Codex
 * said, when Codex is one of them.
 */
export async function agentsStep(
  p: Prompter,
  deps: AgentsStepDependencies,
  options: AgentsStepOptions = {},
): Promise<CodexTurn | undefined> {
  p.heading(
    options.quick === true ? "Your agents" : "Which of your agents get Varys?",
    options.step,
  );
  const found = await readyOrSkipped(p, deps, options.found);
  if (found === undefined) return undefined;
  const ready = found.filter((agent) => agent.ready);
  const before = await leftOutAgents(deps.paths.config);
  const ticked = ready.filter((agent) => !before.includes(agent.id)).map((agent) => agent.id);
  if (options.quick === true) {
    const turn = await connect(p, deps, ready, ticked);
    await ownAgentFrom(p, deps, found, ticked);
    return turn;
  }

  p.say(
    "Their chats get Varys's tools to hear, see and speak, hooks that tell Varys when a chat finishes or needs you, and the skill that says how to use them.",
    "quiet",
  );
  const picked = await p.multiSelect("", found.map(choice), ticked);
  const chosen = picked === skipped ? ticked : picked;
  const leftOut = ready.filter((agent) => !chosen.includes(agent.id)).map((agent) => agent.id);

  // An agent left out before that isn't here now stays left out.
  await saveLeftOutAgents(deps.paths.config, [
    ...before.filter((id) => !ready.some((agent) => agent.id === id)),
    ...leftOut,
  ]);
  const turn = await connect(p, deps, ready, chosen);
  await ownAgentFrom(p, deps, found, chosen);
  if (leftOut.length > 0) {
    await disconnectAgents({
      agents: leftOut,
      keep: chosen,
      env: deps.env,
      userHome: deps.userHome,
      exec: deps.exec,
      say: () => {},
    });
    p.note(`${labels(ready, leftOut)} ${leftOut.length === 1 ? "doesn't" : "don't"} get Varys.`);
  }
  return turn;
}

/**
 * Varys runs the user's spoken requests and routines on an agent of its own, Claude Code unless
 * set otherwise. When more than one it can start is ready and chosen, the user picks which, on
 * Quick too, with the one set first so Enter keeps it. When the one set isn't on this computer
 * and another that Varys can start is, as on a computer with only Codex, that one takes over.
 * "none", picked by the user, stays.
 */
async function ownAgentFrom(
  p: Prompter,
  deps: AgentsStepDependencies,
  found: readonly FoundAgent[],
  chosen: readonly ConnectableAgent[],
): Promise<void> {
  const agent = recordOrEmpty(recordOrEmpty(await readConfigFile(deps.paths.config)).agent);
  const current = typeof agent.default === "string" ? agent.default : builtInAgents[0]?.id;
  if (current === noAgentId) return;
  // Only a built-in agent: one config.json adds is the user's own pick, not this step's.
  if (!builtInAgents.some((kind) => kind.id === current)) return;
  const startable = found.filter(
    (one) =>
      one.ready && chosen.includes(one.id) && builtInAgents.some((kind) => kind.id === one.id),
  );
  const now = startable.find((one) => one.id === current);
  let other: FoundAgent | undefined;
  if (now !== undefined && startable.length > 1) {
    const picked = await p.select(
      "Which one runs what you ask Varys out loud?",
      startable.map((one) => ({ value: one.id, label: one.label })),
      startable.indexOf(now),
    );
    other = startable.find((one) => one.id === picked && one !== now);
  } else if (!found.some((one) => one.id === current && one.ready)) {
    other = startable[0];
  }
  if (other === undefined) return;
  await saveDefaultAgent(deps.paths.config, other.id);
  p.done(`Varys runs what you ask it out loud on ${other.label}`);
}

/**
 * The agents found, once at least one is ready to connect: with none, the user can install one
 * and check again. Undefined when they go on without one.
 */
async function readyOrSkipped(
  p: Prompter,
  deps: AgentsStepDependencies,
  known: readonly FoundAgent[] | undefined,
): Promise<readonly FoundAgent[] | undefined> {
  const find = () =>
    findAgents({
      userHome: deps.userHome,
      status: deps.status,
      platform: deps.platform,
    });
  let found = known ?? (await find());
  for (;;) {
    if (found.some((agent) => agent.ready)) return found;
    const claude = found.find((agent) => agent.id === "claude-code");
    p.problem(
      `No coding agent is ready for Varys. Claude Code: ${reasonWords(claude)}.`,
      claude?.installed === true
        ? "Sign in to Claude Code in another terminal, then come back here."
        : "Install Claude Code from https://code.claude.com, then run `claude` once and sign in.",
    );
    if (!(await p.enter("Press Enter to check again, or Esc to go on without one."))) {
      p.note("Varys still hears, sees and speaks. Run `varys setup` again to add an agent.");
      return undefined;
    }
    found = await find();
  }
}

/** A row of the tick list: what a ready agent gets, or why it can't get Varys yet. */
function choice(agent: FoundAgent): Choice<ConnectableAgent> {
  return agent.ready
    ? { value: agent.id, label: agent.label, detail: agent.gets.join(" · ") }
    : { value: agent.id, label: agent.label, detail: reasonWords(agent), disabled: true };
}

/** Why an agent isn't ready, without its own name: "not logged in; run `codex login`". */
function reasonWords(agent: FoundAgent | undefined): string {
  const reason = agent?.reason ?? "not found";
  const own = `${agent?.label ?? ""} is `;
  return reason.startsWith(own) ? reason.slice(own.length) : reason;
}

/**
 * Connects the chosen agents and says how each went. Codex also gets a test turn, since signed
 * in doesn't mean its account takes the model it runs on; resolves with what that said.
 */
async function connect(
  p: Prompter,
  deps: AgentsStepDependencies,
  ready: readonly FoundAgent[],
  chosen: readonly ConnectableAgent[],
): Promise<CodexTurn | undefined> {
  if (chosen.length === 0) return undefined;
  const connected = await connectAgents({
    agents: chosen,
    paths: deps.paths,
    env: deps.env,
    userHome: deps.userHome,
    exec: deps.exec,
    cli: deps.cli,
    say: () => {},
    skillSource: deps.skillSource,
    packageRoot: deps.packageRoot,
    platform: deps.platform,
  });
  for (const { id, label } of ready.filter((agent) => chosen.includes(agent.id))) {
    if (connected.agents[id] === true) {
      const plugin = id === "claude-code" && connected.plugin ? " (the Varys plugin)" : "";
      p.done(`${label} is connected: its chats can talk to you out loud through Varys${plugin}`);
    } else {
      p.problem(
        `${label} is ready, but connecting it to Varys didn't fully work.`,
        "Run `varys doctor` after setup to see what's missing.",
      );
    }
  }
  if (!chosen.includes("codex")) return undefined;
  p.say("Trying one short Codex turn, to check the model it runs on…", "quiet");
  const turn = await deps.settleCodex();
  const news = codexTurnNews(turn);
  if (news !== undefined) p.done(news);
  const problem = codexTurnProblem(turn, deps.paths.config);
  if (problem !== undefined) {
    p.problem(problem.text, problem.fix.charAt(0).toUpperCase() + problem.fix.slice(1));
  }
  return turn;
}

/** "Codex", "Codex and Cursor", "Codex, OpenCode and Cursor", in the list's order. */
function labels(agents: readonly FoundAgent[], ids: readonly ConnectableAgent[]): string {
  return listed(agents.filter((agent) => ids.includes(agent.id)).map((agent) => agent.label));
}

import type { VarysPaths } from "../../../core/paths.js";
import {
  type AgentStatus,
  type ConnectableAgent,
  connectAgents,
  disconnectAgents,
  type FoundAgent,
  findAgents,
} from "../../../setup/agents.js";
import { leftOutAgents, saveLeftOutAgents } from "../../../setup/config.js";
import type { Exec } from "../../../setup/plugin.js";
import { type Choice, type Prompter, skipped } from "../prompts.js";

export interface AgentsStepDependencies {
  paths: VarysPaths;
  env: NodeJS.ProcessEnv;
  userHome: string;
  /** How agents run this copy of Varys: the node binary and the entry point. */
  cli: string[];
  status: AgentStatus;
  exec: Exec;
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
 * taken out again and stays out on the next setup.
 */
export async function agentsStep(
  p: Prompter,
  deps: AgentsStepDependencies,
  options: AgentsStepOptions = {},
): Promise<void> {
  p.heading(
    options.quick === true ? "Your agents" : "Which of your agents get Varys?",
    options.step,
  );
  const found = await readyOrSkipped(p, deps, options.found);
  if (found === undefined) return;
  const ready = found.filter((agent) => agent.ready);
  const before = await leftOutAgents(deps.paths.config);
  const ticked = ready.filter((agent) => !before.includes(agent.id)).map((agent) => agent.id);
  if (options.quick === true) {
    await connect(p, deps, ready, ticked);
    return;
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
  await connect(p, deps, ready, chosen);
  if (leftOut.length > 0) {
    await disconnectAgents({
      agents: leftOut,
      keep: chosen,
      env: deps.env,
      userHome: deps.userHome,
      exec: deps.exec,
      say: () => {},
    });
    p.note(`${listed(ready, leftOut)} ${leftOut.length === 1 ? "doesn't" : "don't"} get Varys.`);
  }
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
      ...(deps.platform === undefined ? {} : { platform: deps.platform }),
    });
  let found = known ?? (await find());
  for (;;) {
    if (found.some((agent) => agent.ready)) return found;
    const claude = found.find((agent) => agent.id === "claude-code");
    p.problem(
      `No coding agent is ready for Varys. Claude Code: ${reasonWords(claude)}.`,
      "Install Claude Code from https://code.claude.com, then run `claude` once and sign in.",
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

/** Connects the chosen agents and says how each went. */
async function connect(
  p: Prompter,
  deps: AgentsStepDependencies,
  ready: readonly FoundAgent[],
  chosen: readonly ConnectableAgent[],
): Promise<void> {
  if (chosen.length === 0) return;
  const connected = await connectAgents({
    agents: chosen,
    paths: deps.paths,
    env: deps.env,
    userHome: deps.userHome,
    exec: deps.exec,
    cli: deps.cli,
    say: () => {},
    ...(deps.skillSource === undefined ? {} : { skillSource: deps.skillSource }),
    ...(deps.packageRoot === undefined ? {} : { packageRoot: deps.packageRoot }),
    ...(deps.platform === undefined ? {} : { platform: deps.platform }),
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
}

/** "Codex", "Codex and Cursor", "Codex, OpenCode and Cursor", in the list's order. */
function listed(agents: readonly FoundAgent[], ids: readonly ConnectableAgent[]): string {
  const labels = agents.filter((agent) => ids.includes(agent.id)).map((agent) => agent.label);
  return labels.length === 1
    ? (labels[0] ?? "")
    : `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;
}

import type { Command } from "../command.js";

/**
 * Every `varys` command, by name, each in its own file. A command is loaded only when it runs:
 * agents' hooks run `varys notify` and `varys allowed` around every turn and tool call, so they
 * must not wait for the others' code. `varys --help` loads them all for their help, so a
 * command imports heavy code, such as the native model runtimes, inside `run`.
 */
const loaders = {
  setup: () => import("./setup.js"),
  start: () => import("./start.js"),
  stop: () => import("./stop.js"),
  status: () => import("./status.js"),
  update: () => import("./update.js"),
  uninstall: () => import("./uninstall.js"),
  view: () => import("./view.js"),
  today: () => import("./today.js"),
  doctor: () => import("./doctor.js"),
  permissions: () => import("./permissions.js"),
  say: () => import("./say.js"),
  ask: () => import("./ask.js"),
  look: () => import("./look.js"),
  now: () => import("./now.js"),
  watch: () => import("./watch.js"),
  when: () => import("./when.js"),
  learn: () => import("./learn.js"),
  tell: () => import("./tell.js"),
  agents: () => import("./agents.js"),
  reset: () => import("./reset.js"),
  trace: () => import("./trace.js"),
  use: () => import("./use.js"),
  screen: () => import("./screen.js"),
  pair: () => import("./pair.js"),
  trust: () => import("./trust.js"),
  devices: () => import("./devices.js"),
  adapters: () => import("./adapters.js"),
  camera: () => import("./camera.js"),
  console: () => import("./console.js"),
  check: () => import("./check.js"),
  emit: () => import("./emit.js"),
  hooks: () => import("./hooks.js"),
  notify: () => import("./notify.js"),
  approve: () => import("./approve.js"),
  allowed: () => import("./allowed.js"),
  mcp: () => import("./mcp.js"),
} satisfies Record<string, () => Promise<{ command: Command }>>;

export type CommandName = keyof typeof loaders;

export const commandNames = Object.keys(loaders) as CommandName[];

function isCommandName(name: string): name is CommandName {
  return Object.hasOwn(loaders, name);
}

/** The command called `name`, or undefined when there is none. */
export async function loadCommand(name: string): Promise<Command | undefined> {
  return isCommandName(name) ? (await loaders[name]()).command : undefined;
}

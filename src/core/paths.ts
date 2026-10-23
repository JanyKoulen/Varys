import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface VarysPaths {
  home: string;
  config: string;
  routines: string;
  /** The agent's working folder. It holds only what agents may see: instructions, memory, frames. */
  agent: string;
  memory: string;
  frames: string;
  certs: string;
  models: string;
  state: string;
  logs: string;
  /** One folder per place, holding what belongs to it, e.g. its tasks folder. */
  places: string;
}

/** All runtime data lives under `~/.varys/`, or `VARYS_HOME` when set. Never inside the repo. */
export function varysHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.VARYS_HOME;
  if (override !== undefined && override !== "") {
    return resolve(override);
  }
  return join(homedir(), ".varys");
}

export function varysPaths(env: NodeJS.ProcessEnv = process.env): VarysPaths {
  const home = varysHome(env);
  const agent = join(home, "agent");
  return {
    home,
    config: join(home, "config.json"),
    routines: join(home, "routines"),
    agent,
    memory: join(agent, "memory"),
    frames: join(agent, "frames"),
    certs: join(home, "certs"),
    models: join(home, "models"),
    state: join(home, "state.json"),
    logs: join(home, "logs"),
    places: join(home, "places"),
  };
}

/** Where tasks started in a place work when they belong to no project, e.g. an email. */
export function placeTasksFolder(paths: Pick<VarysPaths, "places">, place: string): string {
  return join(paths.places, place, "tasks");
}

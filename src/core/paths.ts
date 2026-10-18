import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface VarysPaths {
  home: string;
  config: string;
  routines: string;
  memory: string;
  certs: string;
  models: string;
  state: string;
  logs: string;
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
  return {
    home,
    config: join(home, "config.json"),
    routines: join(home, "routines"),
    memory: join(home, "memory"),
    certs: join(home, "certs"),
    models: join(home, "models"),
    state: join(home, "state.json"),
    logs: join(home, "logs"),
  };
}

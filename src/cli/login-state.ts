import { readFile, rename, writeFile } from "node:fs/promises";

// `claude auth status` reports "logged in" even when the session has expired, so the only cheap
// signal is a run that failed to authenticate. It's remembered in state.json so the next
// `varys start` can warn before the first routine fails again.

type State = Record<string, unknown> & { loginNeeded?: Record<string, string> };

async function readState(path: string): Promise<State> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as State)
      : {};
  } catch {
    return {};
  }
}

/** Agents whose last run failed to authenticate, with when that happened. */
export async function agentsNeedingLogin(path: string): Promise<Record<string, string>> {
  const state = await readState(path);
  const needed = state.loginNeeded;
  return typeof needed === "object" && needed !== null ? needed : {};
}

export async function recordLogin(
  path: string,
  agent: string,
  ok: boolean,
  at = new Date(),
): Promise<void> {
  const state = await readState(path);
  const needed = { ...(state.loginNeeded ?? {}) };
  if (ok === (needed[agent] === undefined)) {
    return;
  }
  if (ok) {
    delete needed[agent];
  } else {
    needed[agent] = at.toISOString();
  }
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ ...state, loginNeeded: needed }, null, 2)}\n`, {
    mode: 0o600,
  });
  await rename(temporary, path);
}

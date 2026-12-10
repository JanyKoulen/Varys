import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { errorMessage, isRecord, recordOrEmpty } from "../core/unknown.js";
import { consumeLines, endProgram, programToStart, spawnProgram } from "./process.js";

// Codex runs a hook only once it is trusted: `hooks.state."<key>".trusted_hash` in its config
// must be the hook's current hash. Codex works out both: the key from the hook's file, event and
// place in that file, the hash from the hook's whole definition as Codex reads it, defaults and
// all. So Varys never works them out itself, which would break with the next Codex that adds a
// field: `codex app-server` says them in `hooks/list`, and Varys trusts exactly the hooks it
// installed, the way Codex's own /hooks review does (`config/batchWrite`).

type Json = Record<string, unknown>;

/** A hook as Codex's `hooks/list` shows it, as far as Varys reads it. */
const codexHookSchema = z.looseObject({
  key: z.string().min(1),
  /** In camel case, e.g. "permissionRequest". */
  eventName: z.string(),
  command: z.string().nullish(),
  matcher: z.string().nullish(),
  /** Where the hook comes from, e.g. "user" for hooks.json, "sessionFlags" for `-c`. */
  source: z.string(),
  sourcePath: z.string(),
  currentHash: z.string().min(1),
  trustStatus: z.string(),
});

export type CodexHook = z.infer<typeof codexHookSchema>;

/** A hook Varys put in place: its event as Codex's config names it, and its command. */
export interface WantedCodexHook {
  event: string;
  command: string;
  matcher?: string;
}

/** How to start Codex: the program, arguments before Varys's own, and its environment. */
export interface CodexProgram {
  command?: string;
  commandArgs?: readonly string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
}

/** Sends one request to `codex app-server`; resolves with its result, rejects with its error. */
export type CodexRequest = (method: string, params: Json) => Promise<unknown>;

/** How long Codex has to start and answer Varys's few questions. */
const appServerMs = 10_000;
const clientInfo = { name: "varys", title: "Varys", version: "0" };

/**
 * Starts `codex app-server` with `config` (`-c` pairs, before the subcommand), lets `use` ask it
 * what it needs, and ends it. Rejects when Codex isn't installed, or doesn't answer in time.
 */
export async function withCodexAppServer<T>(
  program: CodexProgram,
  config: readonly string[],
  use: (request: CodexRequest) => Promise<T>,
  timeoutMs = appServerMs,
): Promise<T> {
  const args = [...(program.commandArgs ?? []), ...config, "app-server"];
  const child = spawnProgram(programToStart(program.command ?? "codex", args, program.env), {
    cwd: program.cwd,
    env: program.env,
  });
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (e: Error) => void }
  >();
  let ended: Error | undefined;
  const fail = (error: Error) => {
    ended ??= error;
    for (const waiting of pending.values()) waiting.reject(error);
    pending.clear();
  };
  let lines = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    lines = consumeLines(lines, chunk, (line) => {
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (!isRecord(message)) return;
      if (typeof message.method === "string") {
        // Codex asking something of Varys: nothing here answers it.
        if (message.id !== undefined) {
          write({ id: message.id, error: { code: -32601, message: "Varys can't answer this" } });
        }
        return;
      }
      if (typeof message.id !== "number") return;
      const waiting = pending.get(message.id);
      pending.delete(message.id);
      if (message.error !== undefined) {
        const { message: why } = recordOrEmpty(message.error);
        waiting?.reject(new Error(typeof why === "string" ? why : "codex refused"));
      } else {
        waiting?.resolve(message.result);
      }
    });
  });
  child.stderr?.resume();
  child.stdin?.on("error", () => {});
  child.on("error", (error) => fail(error));
  child.on("close", () => fail(new Error("codex app-server ended")));
  const write = (message: Json) => child.stdin?.write(`${JSON.stringify(message)}\n`);
  let requests = 0;
  const request: CodexRequest = (method, params) =>
    new Promise((resolve, reject) => {
      if (ended !== undefined) {
        reject(ended);
        return;
      }
      requests += 1;
      pending.set(requests, { resolve, reject });
      write({ id: requests, method, params });
    });
  const timer = setTimeout(
    () => fail(new Error("codex app-server didn't answer in time")),
    timeoutMs,
  );
  try {
    await request("initialize", { clientInfo, capabilities: null });
    write({ method: "initialized" });
    return await use(request);
  } finally {
    clearTimeout(timer);
    await endProgram(child, 1000);
  }
}

/** The hooks Codex has for `cwd`: the user's, the project's and those given with `-c`. */
export async function listCodexHooks(request: CodexRequest, cwd: string): Promise<CodexHook[]> {
  const result = recordOrEmpty(await request("hooks/list", { cwds: [cwd] }));
  const data = Array.isArray(result.data) ? result.data : [];
  const hooks = recordOrEmpty(data[0]).hooks;
  if (!Array.isArray(hooks)) return [];
  return hooks.flatMap((hook) => {
    const parsed = codexHookSchema.safeParse(hook);
    return parsed.success ? [parsed.data] : [];
  });
}

/** "PermissionRequest" as `hooks/list` names it, "permissionRequest". */
function listedEvent(event: string): string {
  return `${event[0]?.toLowerCase() ?? ""}${event.slice(1)}`;
}

/** Whether a listed hook is one of `wanted`: the same event, command and matcher. */
export function isWantedHook(hook: CodexHook, wanted: readonly WantedCodexHook[]): boolean {
  return wanted.some(
    (each) =>
      listedEvent(each.event) === hook.eventName &&
      each.command === hook.command &&
      (each.matcher ?? null) === (hook.matcher ?? null),
  );
}

/** The `hooks.state` entries that trust these hooks as they are now. */
export function trustedState(
  hooks: readonly CodexHook[],
): Record<string, { trusted_hash: string }> {
  return Object.fromEntries(hooks.map((hook) => [hook.key, { trusted_hash: hook.currentHash }]));
}

/** Whether Codex runs a hook: one it manages, or one trusted as it is now. */
export const runsHook = (hook: CodexHook) =>
  hook.trustStatus === "trusted" || hook.trustStatus === "managed";

async function samePath(a: string, b: string): Promise<boolean> {
  const real = (path: string) => realpath(path).catch(() => resolve(path));
  return (await real(a)) === (await real(b));
}

/** How trusting Varys's hooks in Codex went. */
export type CodexTrust =
  /** `added` were trusted just now; `untrusted` still need the user's review in /hooks. */
  | { added: number; untrusted: number }
  /** Codex couldn't say, e.g. it isn't installed or is too old to list its hooks. */
  | { unavailable: string };

/**
 * Trusts the hooks Varys installed in Codex's user hooks file `hooksFile`, and only those: each
 * listed there with the event, command and matcher of one of `wanted`. Codex writes the trust in
 * its own config.toml, where the user's own settings stay as they are.
 */
export async function trustCodexHooks(
  program: CodexProgram,
  hooksFile: string,
  wanted: readonly WantedCodexHook[],
): Promise<CodexTrust> {
  try {
    return await withCodexAppServer(program, [], async (request) => {
      const ours = async () => {
        const listed = await listCodexHooks(request, program.cwd);
        const found: CodexHook[] = [];
        for (const hook of listed) {
          if (
            hook.source === "user" &&
            isWantedHook(hook, wanted) &&
            (await samePath(hook.sourcePath, hooksFile))
          ) {
            found.push(hook);
          }
        }
        return found;
      };
      const before = await ours();
      const toTrust = before.filter((hook) => !runsHook(hook));
      if (toTrust.length > 0) {
        await request("config/batchWrite", {
          edits: [
            { keyPath: "hooks.state", mergeStrategy: "upsert", value: trustedState(toTrust) },
          ],
          reloadUserConfig: true,
        });
      }
      const trusted = (await ours()).filter(runsHook).length;
      return { added: toTrust.length, untrusted: Math.max(0, wanted.length - trusted) };
    });
  } catch (error) {
    return { unavailable: errorMessage(error) };
  }
}

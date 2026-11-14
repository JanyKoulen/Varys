import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Approve, createBridge, type Notify, type OpenCodeClient } from "./bridge.js";

// Varys's plugin for OpenCode. `varys setup` puts a one-line file in OpenCode's plugins folder
// that loads this one from the copy of Varys it set up, so an update to Varys updates it too.
// OpenCode calls every function this module exports as a plugin: export nothing else here.

/** This copy's `varys` script: it finds Node, and answers at once while Varys isn't running. */
const varysScript = fileURLToPath(new URL("../../plugin/bin/varys", import.meta.url));
/** A report gives up after this long, as a hook would. */
const notifyTimeoutMs = 5000;
/** Long enough for two spoken questions and their answers, as Claude Code's approve hook. */
const approveTimeoutMs = 600_000;

/** Runs `varys <args>` with `input` on stdin; resolves with what it printed, "" if it failed. */
function runVarys(
  args: string[],
  input: unknown,
  options: { timeoutMs: number; env?: Record<string, string>; signal?: AbortSignal },
): Promise<string> {
  return new Promise((resolve) => {
    let printed = "";
    const child = spawn("/bin/sh", [varysScript, ...args], {
      stdio: ["pipe", "pipe", "ignore"],
      env: { ...process.env, ...options.env },
    });
    const stop = () => child.kill();
    const timer = setTimeout(stop, options.timeoutMs);
    options.signal?.addEventListener("abort", stop, { once: true });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      printed += chunk;
    });
    child.stdin.on("error", () => {});
    child.on("error", () => resolve(""));
    child.on("close", () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", stop);
      resolve(printed);
    });
    child.stdin.end(JSON.stringify(input));
  });
}

const notify: Notify = (report, inbox) =>
  runVarys(["notify", "--source", "opencode"], report, {
    timeoutMs: notifyTimeoutMs,
    ...(inbox === undefined ? {} : { env: { VARYS_INBOX: inbox } }),
  });

// Killing it hangs up on Varys, which stops asking.
const approve: Approve = (request, signal) =>
  runVarys(["approve"], request, { timeoutMs: approveTimeoutMs, signal });

export const VarysPlugin = async ({
  client,
  directory,
}: {
  client: OpenCodeClient;
  directory: string;
}) => {
  const bridge = createBridge({
    client,
    directory,
    // Unix sockets only; on Windows the sessions are still listed, without an inbox.
    inboxFolder:
      process.platform === "win32"
        ? undefined
        : join(process.env.VARYS_HOME || join(homedir(), ".varys"), "inbox"),
    notify,
    approve,
  });
  return {
    event: bridge.event,
    "chat.message": bridge.chatMessage,
    "experimental.chat.system.transform": bridge.system,
    dispose: bridge.dispose,
  };
};

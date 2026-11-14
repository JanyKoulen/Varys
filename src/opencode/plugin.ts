import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBridge, type Notify, type OpenCodeClient } from "./bridge.js";

// Varys's plugin for OpenCode. `varys setup` puts a one-line file in OpenCode's plugins folder
// that loads this one from the copy of Varys it set up, so an update to Varys updates it too.
// OpenCode calls every function this module exports as a plugin: export nothing else here.

/** This copy's `varys` script: it finds Node, and answers at once while Varys isn't running. */
const varysScript = fileURLToPath(new URL("../../plugin/bin/varys", import.meta.url));
/** A report gives up after this long, as a hook would. */
const notifyTimeoutMs = 5000;

const notify: Notify = (report, inbox) =>
  new Promise((resolve) => {
    let printed = "";
    const child = spawn("/bin/sh", [varysScript, "notify", "--source", "opencode"], {
      stdio: ["pipe", "pipe", "ignore"],
      env: { ...process.env, ...(inbox === undefined ? {} : { VARYS_INBOX: inbox }) },
    });
    const timer = setTimeout(() => child.kill(), notifyTimeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      printed += chunk;
    });
    child.stdin.on("error", () => {});
    child.on("error", () => resolve(""));
    child.on("close", () => {
      clearTimeout(timer);
      resolve(printed);
    });
    child.stdin.end(JSON.stringify(report));
  });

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
  });
  return {
    event: bridge.event,
    "chat.message": bridge.chatMessage,
    "experimental.chat.system.transform": bridge.system,
    dispose: bridge.dispose,
  };
};

import { spawn } from "node:child_process";
import { hasClaudeDesktop, moveTodayToDesktop } from "../../chats/desktop-app.js";
import { createControlClient } from "../../control/control-client.js";
import { defined } from "../../core/defined.js";
import type { Output } from "../../core/output.js";
import type { VarysPaths } from "../../core/paths.js";
import { readTrace } from "../../core/trace-file.js";
import { createDayBook, dayBookFile } from "../../memory/day-session.js";
import { parseAppConfig, readConfigFile } from "../../setup/config.js";
import { trustHere, trustState } from "../../setup/trust.js";
import { colorLevel } from "../view/text.js";
import type { SetupPart } from "./parts.js";
import { createPrompter, WizardCancelled } from "./prompts.js";
import { runSetupPart, runSetupWizard } from "./setup-wizard.js";

/** Opens a page in the default browser. */
export function openUrl(url: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  const [command, args] =
    platform === "darwin"
      ? ["open", [url]]
      : platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  return new Promise((resolve, reject) => {
    const child = spawn(command, args as string[], { stdio: "ignore", detached: true });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

/**
 * Runs the setup wizard on this process's terminal, then opens the live view on the Varys it
 * started.
 */
export async function runWizardInTerminal(context: {
  paths: VarysPaths;
  env: NodeJS.ProcessEnv;
  output: Output;
  /** One part of setup on its own, as `varys setup voice`. */
  part?: SetupPart;
}): Promise<number> {
  const { paths, env } = context;
  const level = colorLevel(process.stdout.getColorDepth?.() ?? 1, env);
  const prompter = createPrompter(process.stdin, process.stdout, level);
  const client = createControlClient(paths);
  const trace = () => readTrace(paths.logs, new Date());
  if (context.part !== undefined) {
    try {
      return await runSetupPart(
        { paths, env, prompter, sound: { client, readTrace: trace } },
        context.part,
      );
    } catch (error) {
      if (!(error instanceof WizardCancelled)) throw error;
      context.output.out("");
      context.output.out("Stopped. Nothing after the last ✓ was saved.");
      return 130;
    } finally {
      prompter.close();
    }
  }
  const script = process.argv[1] ?? "";
  const startVarys = () =>
    spawn(process.execPath, [script, "start"], { env, stdio: ["ignore", "pipe", "pipe"] });
  // The try ends in today's chat, opened in the Claude desktop app where there is one.
  const openToday = hasClaudeDesktop(env)
    ? () =>
        moveTodayToDesktop({
          book: createDayBook({ file: dayBookFile(paths) }),
          folder: paths.agent,
          at: Date.now(),
          letGo: () => client.letGo(),
        })
    : undefined;
  let result: Awaited<ReturnType<typeof runSetupWizard>>;
  try {
    result = await runSetupWizard({
      paths,
      env,
      prompter,
      chat: client,
      tryIt: {
        startVarys,
        client,
        openUrl,
        platform: process.platform,
        readTrace: trace,
        trust: { state: () => trustState(paths.home), trust: () => trustHere(paths.home) },
        ...defined({ openToday }),
      },
    });
  } catch (error) {
    if (error instanceof WizardCancelled) {
      context.output.out("");
      context.output.out("Setup stopped. Run `varys setup` to pick up where you left off.");
      return 130;
    }
    throw error;
  } finally {
    prompter.close();
  }
  if (result.varys === undefined) return result.code;
  const { runView } = await import("../view/terminal.js");
  const agent = await readConfigFile(paths.config)
    .then((raw) => parseAppConfig(raw).agent.default)
    .catch(() => undefined);
  return runView({
    client,
    stdin: process.stdin,
    stdout: process.stdout,
    env,
    paths,
    ...defined({ agent }),
    startVarys,
    varys: result.varys,
  });
}

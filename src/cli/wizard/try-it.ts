import type { ChildProcess } from "node:child_process";
import type { ControlClient } from "../control-client.js";
import type { ViewState } from "../control-protocol.js";
import { type Prompter, skipped } from "./prompts.js";

/** What the wizard needs to start Varys and have the user try it. */
export interface TryItDependencies {
  /** Starts `varys start` in the background. */
  startVarys: () => ChildProcess;
  client: Pick<ControlClient, "watch" | "say" | "sensors" | "learn">;
  /** Opens a page in the user's browser. */
  openUrl: (url: string) => Promise<void>;
  platform: NodeJS.Platform;
  /** How long Varys may take to start. */
  startTimeoutMs?: number;
}

/** Follows the running Varys until `ready` says yes; keeps trying while it is still starting. */
export async function waitForState(
  client: Pick<ControlClient, "watch">,
  ready: (state: ViewState) => boolean,
  signal: AbortSignal,
  onState: (state: ViewState) => void = () => {},
): Promise<ViewState> {
  while (!signal.aborted) {
    const stop = new AbortController();
    const abort = () => stop.abort();
    signal.addEventListener("abort", abort);
    let found: ViewState | undefined;
    try {
      await client.watch((state) => {
        onState(state);
        if (found === undefined && ready(state)) {
          found = state;
          stop.abort();
        }
      }, stop.signal);
    } catch {
      // Not running yet, or it just restarted.
    } finally {
      signal.removeEventListener("abort", abort);
    }
    if (found !== undefined) return found;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("stopped waiting");
}

/** The microphone's level as a bar, for a step where the user talks. */
export const levelBar = (paint: Prompter["paint"], level: number) => {
  const full = Math.round(Math.min(1, level * 3) * 20);
  return `${paint("mic", "quiet")} ${paint("█".repeat(full), "listen")}${paint("░".repeat(20 - full), "faint")}`;
};

const cameraOn = (state: ViewState) => state.places.some((place) => place.devices.camera?.on);
const heardWake = (line: string) =>
  line.startsWith("heard Hey Varys on") || line.startsWith("paying attention on");

/**
 * The second half of setup: starts Varys, lets the camera in from the browser, has Varys say hi
 * and the user say "Hey Varys". Resolves with the Varys it started, for the live view to keep.
 */
export async function tryIt(
  p: Prompter,
  deps: TryItDependencies,
  options: { name?: string; step: (n: number) => string; first: number },
): Promise<ChildProcess | undefined> {
  const { client } = deps;
  p.heading("Starting Varys", options.step(options.first));
  let child: ChildProcess | undefined;
  const running = await client.sensors().then(
    () => true,
    () => false,
  );
  if (running) {
    p.note("Varys is already running. Restart it later to use what you just set.");
  } else {
    if (deps.platform === "darwin") {
      p.say(
        "macOS may ask whether your terminal can use the microphone. Choose OK: Varys hears you through the Mac's own microphone.",
        "quiet",
      );
    }
    child = deps.startVarys();
    const output: string[] = [];
    const keep = (chunk: Buffer) => {
      output.push(...chunk.toString("utf8").split(/\r?\n/).filter(Boolean));
      output.splice(0, Math.max(0, output.length - 12));
    };
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    const exited = new Promise<"exited">((resolve) => child?.once("exit", () => resolve("exited")));
    const started = await p.wait("Starting Varys…", async (signal) => {
      const timeout = AbortSignal.timeout(deps.startTimeoutMs ?? 90_000);
      const both = AbortSignal.any([signal, timeout]);
      return Promise.race([
        waitForState(client, () => true, both).then(() => "running" as const),
        exited,
      ]).catch(() => "slow" as const);
    });
    if (started === "exited" || started === "slow") {
      p.problem(
        started === "exited" ? "Varys stopped while starting:" : "Varys is taking long to start:",
      );
      for (const line of output.slice(-6)) p.say(line.trim(), "quiet");
      p.say("Run `varys start` to see everything it says.", "quiet");
      if (started === "slow") child.kill("SIGINT");
      return undefined;
    }
    if (started === skipped) {
      p.note("Varys keeps starting in the background.");
      return child;
    }
    p.done("Varys is running");
  }

  // The camera: the one thing that needs the browser.
  const first = await waitForState(client, () => true, AbortSignal.timeout(10_000)).catch(
    () => undefined,
  );
  const consoleUrl = first?.consoleUrl;
  if (first !== undefined && cameraOn(first)) {
    p.done("A camera is already on");
  } else if (consoleUrl !== undefined) {
    p.say(
      "Varys sees you through this computer's camera, from a browser tab: the one step a terminal can't do.",
    );
    if (await p.enter("Press Enter to open the camera page, or Esc to skip.")) {
      const page = `${consoleUrl}#setup`;
      await deps.openUrl(page).catch(() => undefined);
      p.say(`If it didn't open, go to ${page}`, "quiet");
      const camera = await p.wait("Click Allow camera on the page…", (signal) =>
        waitForState(client, cameraOn, signal),
      );
      if (camera === skipped) p.note("No camera for now. Open the console any time to add it.");
      else p.done("Camera connected. Keep that tab open so Varys can see you.");
    }
  }

  // Varys speaks.
  try {
    await client.say({ text: `Hi${options.name ? ` ${options.name}` : ""}, I'm Varys.` });
    const heard = await p.select("Did you hear Varys say hi?", [
      { value: true, label: "Yes" },
      { value: false, label: "No" },
    ]);
    if (heard === false) {
      p.note("Check the volume, or press d in the live view to pick another speaker.");
    }
  } catch (error) {
    p.problem(`Varys couldn't speak: ${error instanceof Error ? error.message : error}`);
  }

  // The user speaks.
  p.heading('Say "Hey Varys"', options.step(options.first + 1));
  let latest: ViewState | undefined;
  const live = () => levelBar(p.paint, latest?.levels.at(-1) ?? 0);
  const seen = new Set((latest ?? first)?.log.map((line) => `${line.at} ${line.text}`) ?? []);
  const since = Date.now();
  const woke = await p.wait(
    'Say "Hey Varys" out loud',
    (signal) =>
      waitForState(
        client,
        (state) =>
          state.log.some((line) => !seen.has(`${line.at} ${line.text}`) && heardWake(line.text)),
        signal,
        (state) => {
          latest = state;
        },
      ),
    live,
  );
  if (woke === skipped) {
    p.note('Say "Hey Varys" whenever you like; it also helps Varys learn your voice.');
    return child;
  }
  p.done("Varys heard you");
  const answer = await p.wait(
    "Now ask something, like: what time is it?",
    (signal) =>
      waitForState(
        client,
        (state) => state.conversation.some((line) => line.who === "varys" && line.at > since),
        signal,
        (state) => {
          latest = state;
        },
      ),
    live,
  );
  if (answer !== skipped) {
    const said = answer.conversation.filter((line) => line.who === "varys" && line.at > since);
    p.done(`Varys: ${said.at(-1)?.text ?? ""}`);
  }
  return child;
}

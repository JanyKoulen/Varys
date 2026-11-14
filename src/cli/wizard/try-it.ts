import type { ChildProcess } from "node:child_process";
import type { MovedToday } from "../../chats/desktop-app.js";
import type { ControlClient } from "../../control/control-client.js";
import type { ViewState } from "../../control/control-protocol.js";
import { errorMessage } from "../../core/unknown.js";
import { stopStartedVarys } from "../stop-varys.js";
import { type Prompter, skipped } from "./prompts.js";

/** What the wizard needs to start Varys and have the user try it. */
export interface TryItDependencies {
  /** Starts `varys start` in the background. */
  startVarys: () => ChildProcess;
  client: Pick<ControlClient, "watch" | "say" | "sensors" | "learn" | "stop">;
  /** Opens a page in the user's browser. */
  openUrl: (url: string) => Promise<void>;
  platform: NodeJS.Platform;
  /**
   * Moves today's chat into the Claude desktop app, where the user sees what they said and the
   * answer. Undefined without the app.
   */
  openToday?: () => Promise<MovedToday>;
  /** How long to wait between tries while Varys still holds today's chat. */
  retryMs?: number;
  /** How long Varys may take to start. */
  startTimeoutMs?: number;
  /** How long the computer's own microphone and speaker may take to come on. */
  soundWaitMs?: number;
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

export const cameraOn = (state: ViewState) =>
  state.places.some((place) => place.devices.camera?.on);
export const microphoneOn = (state: ViewState) =>
  state.places.some((place) => place.devices.microphone?.on);
const speakerOn = (state: ViewState) => state.places.some((place) => place.devices.speaker?.on);
const soundOn = (state: ViewState) => microphoneOn(state) && speakerOn(state);
const heardWake = (line: string) =>
  line.startsWith("heard Hey Varys on") || line.startsWith("paying attention on");

/**
 * The second half of setup: starts Varys, lets the camera in from the browser, has Varys say hi
 * and the user say "Hey Varys". Resolves with the Varys it started, for the live view to keep.
 */
export async function tryIt(
  p: Prompter,
  deps: TryItDependencies,
  options: {
    name?: string;
    step: (n: number) => string;
    first: number;
    /** False when what hears "Hey Varys" didn't download, so the user isn't asked to say it. */
    hears?: boolean;
  },
): Promise<ChildProcess | undefined> {
  const { client } = deps;
  p.heading("Starting Varys", options.step(options.first));
  let child: ChildProcess | undefined;
  const running = await client.sensors().then(
    () => true,
    () => false,
  );
  if (running) {
    p.note(
      "Varys is already running. To use what you just set, run `varys stop`, then start it again.",
    );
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
      if (started === "slow") await stopStartedVarys(child, client);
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

  // Sound. The Mac's or computer's own microphone and speaker are on as soon as Varys runs, or
  // the console tab brings them; without them, the steps below could only wait.
  let sound: ViewState | undefined;
  await waitForState(client, soundOn, AbortSignal.timeout(deps.soundWaitMs ?? 5_000), (state) => {
    sound = state;
  }).catch(() => undefined);
  if (sound !== undefined && !soundOn(sound) && consoleUrl !== undefined) {
    const missing = [
      ...(microphoneOn(sound) ? [] : ["microphone"]),
      ...(speakerOn(sound) ? [] : ["speaker"]),
    ];
    p.problem(
      `No ${missing.join(" or ")} is on, so Varys can't ${microphoneOn(sound) ? "answer" : "hear"} you yet.`,
    );
    if (await p.enter("Press Enter to turn them on in the console page, or Esc to skip.")) {
      const page = `${consoleUrl}#setup`;
      await deps.openUrl(page).catch(() => undefined);
      p.say(`If it didn't open, go to ${page}`, "quiet");
      const on = await p.wait("Click Start camera and microphone on the page…", (signal) =>
        waitForState(client, soundOn, signal),
      );
      if (on !== skipped) {
        sound = on;
        p.done("Microphone and speaker on. Keep that tab open so Varys can hear and answer you.");
      }
    }
  }
  const canSpeak = sound === undefined || speakerOn(sound);
  const canListen = sound === undefined || microphoneOn(sound);
  const turnOn = "Open the console any time and click Start camera and microphone.";

  // Varys speaks.
  if (!canSpeak) {
    p.note(`Varys can't say hi without a speaker. ${turnOn}`);
  } else {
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
      p.problem(`Varys couldn't speak: ${errorMessage(error)}`);
    }
  }

  // The user speaks.
  p.heading('Say "Hey Varys"', options.step(options.first + 1));
  if (options.hears === false) {
    p.problem(
      "Varys can't hear \"Hey Varys\" yet: what hears it didn't download.",
      "Run `varys setup` again once the download works; it keeps everything you set.",
    );
    return child;
  }
  if (!canListen) {
    p.note(`Varys can't hear "Hey Varys" without a microphone. ${turnOn}`);
    return child;
  }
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
    await showToday(p, deps);
  }
  return child;
}

/** Tries before giving up on a chat Varys still holds, e.g. while its process closes. */
const openTries = 5;

/**
 * Ends the try by showing where it all went: today's chat, a normal Claude Code chat, opened in
 * the Claude app when the user says so.
 */
async function showToday(p: Prompter, deps: TryItDependencies): Promise<void> {
  const open = deps.openToday;
  if (open === undefined) {
    p.say(
      "What you said and the answer are in today's chat with Varys, a normal Claude Code chat. `varys today` opens it any time.",
      "quiet",
    );
    return;
  }
  p.say(
    "What you said and the answer are in today's chat with Varys, a normal Claude Code chat. It can sit in the Claude app with your other chats.",
  );
  if (!(await p.enter("Press Enter to open it in the Claude app, or Esc to skip."))) {
    p.note("`varys today` opens it in the Claude app any time.");
    return;
  }
  const moved = await p.wait("Opening today's chat…", async (signal) => {
    for (let tries = 1; ; tries += 1) {
      const result = await open();
      // Varys may need a moment to finish its answer and let go of the chat.
      const held = !result.ok && (result.reason === "answering" || result.reason === "busy");
      if (!held || tries >= openTries || signal.aborted) return result;
      await new Promise((resolve) => setTimeout(resolve, deps.retryMs ?? 2_000));
    }
  });
  if (moved === skipped) {
    p.note("`varys today` opens it in the Claude app any time.");
  } else if (moved.ok) {
    p.done(`Today's chat is in the Claude app, as "${moved.name}"`);
  } else if (moved.reason === "nothing") {
    p.note("Claude hasn't answered anything today yet. `varys today` opens the chat once it has.");
  } else {
    const why = moved.reason === "failed" ? ` (${moved.detail ?? "it didn't say why"})` : "";
    p.note(`Couldn't open it in the Claude app yet${why}. \`varys today\` opens it any time.`);
  }
}

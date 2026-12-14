import type { ChildProcess } from "node:child_process";
import type { MovedToday } from "../../chats/desktop-app.js";
import type { ControlClient } from "../../control/control-client.js";
import type { ViewState } from "../../control/control-protocol.js";
import { errorMessage } from "../../core/unknown.js";
import { stopStartedVarys } from "../stop-varys.js";
import { type Prompter, skipped } from "./prompts.js";
import { cameraStep } from "./steps/camera.js";
import { soundCheckStep } from "./steps/sound-check.js";
import { type TrustStepDependencies, trustStep } from "./steps/trust.js";
import { microphoneOn, soundOn, speakerOn, waitForState } from "./varys-state.js";

/** What the wizard needs to start Varys and have the user try it. */
export interface TryItDependencies {
  /** Starts `varys start` in the background. */
  startVarys: () => ChildProcess;
  client: Pick<
    ControlClient,
    "watch" | "say" | "ask" | "places" | "use" | "sensors" | "learn" | "stop"
  >;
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
  /** Today's trace, where Varys times each answer, for the sound check to show. */
  readTrace?: () => Promise<string | undefined>;
  /** How long Varys listens for the answer to its question in the sound check. */
  answerMs?: number;
  /** Trusts Varys's certificate on this computer, once the user says so. */
  trust?: Omit<TrustStepDependencies, "platform">;
}

/**
 * The second half of setup, three steps: starts Varys, checks the sound both ways with a first
 * question, then lets the camera in from the browser. Resolves with the Varys it started, for the
 * live view to keep.
 */
export async function tryIt(
  p: Prompter,
  deps: TryItDependencies,
  options: {
    name?: string;
    /** Each step's label, e.g. "step 7 of 10". */
    steps: { start: string; sound: string; camera: string };
    /** False when what hears "Hey Varys" didn't download, so the user isn't asked to say it. */
    hears?: boolean;
    /** Quick setup: no choices that have a good default. */
    quick?: boolean;
  },
): Promise<ChildProcess | undefined> {
  const { client } = deps;
  p.heading("Starting Varys", options.steps.start);
  let child: ChildProcess | undefined;
  /** What the Varys started here said about the computer's own audio failing, newest last. */
  const audioProblems: string[] = [];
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
      const lines = chunk.toString("utf8").split(/\r?\n/).filter(Boolean);
      output.push(...lines);
      output.splice(0, Math.max(0, output.length - 12));
      audioProblems.push(...lines.map((line) => line.trim()).filter(isAudioProblem));
      audioProblems.splice(0, Math.max(0, audioProblems.length - 2));
    };
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    const exited = new Promise<"exited">((resolve) => {
      child?.once("exit", () => resolve("exited"));
      // It couldn't start at all, e.g. once an update took away the Node it runs with: no exit
      // follows, and the reason is shown with what it printed.
      child?.on("error", (error) => {
        output.push(errorMessage(error));
        resolve("exited");
      });
    });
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

  const first = await waitForState(client, () => true, AbortSignal.timeout(10_000)).catch(
    () => undefined,
  );
  const consoleUrl = first?.consoleUrl;

  // Sound. The Mac's or computer's own microphone and speaker are on as soon as Varys runs, or
  // the console tab brings them; without them, the sound check could only wait.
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
    // Why the computer's own microphone and speaker didn't come on, as Varys said it.
    for (const line of audioProblems) p.say(line, "quiet");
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

  const answered = await soundCheckStep(
    p,
    {
      client,
      readTrace: deps.readTrace,
      answerMs: deps.answerMs,
    },
    {
      name: options.name,
      step: options.steps.sound,
      canListen: sound === undefined || microphoneOn(sound),
      canSpeak: sound === undefined || speakerOn(sound),
      hears: options.hears,
      quick: options.quick,
    },
  );
  if (answered) await showToday(p, deps);

  await cameraStep(p, deps, { step: options.steps.camera, consoleUrl });
  if (deps.trust !== undefined) await trustStep(p, { ...deps.trust, platform: deps.platform });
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

/** A line `varys start` prints when the computer's own microphone and speaker fail. */
function isAudioProblem(line: string): boolean {
  return /^(Computer|Mac) audio\b/.test(line) && /\b(is off|could not|keeps stopping)\b/.test(line);
}

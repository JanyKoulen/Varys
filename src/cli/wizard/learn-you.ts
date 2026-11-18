import type { ControlClient } from "../../control/control-client.js";
import { type LessonKind, lessonLines, lessonWaiting } from "../../senses/lesson-words.js";
import type { LessonResult, LessonUpdate } from "../../senses/lessons.js";
import { type Prompter, skipped } from "./prompts.js";
import { cameraOn, levelBar, microphoneOn, waitForState } from "./varys-state.js";

/**
 * The last step of setup: about twenty seconds in which Varys learns the user's voice, from
 * three sentences read out loud, and their face, from a few seconds at the camera. Learning
 * them by chance as Varys goes can take days. Esc skips either.
 */
export async function learnYou(
  p: Prompter,
  client: Pick<ControlClient, "learn" | "watch" | "sensors">,
  options: { step: string },
): Promise<void> {
  p.heading("Teach Varys your voice and face", options.step);
  const running = await client.sensors().then(
    () => true,
    () => false,
  );
  if (!running) {
    p.note("Varys isn't running. Once it is, `varys learn` does this step.");
    return;
  }
  // A lesson without its microphone or camera can only fail, so it waits for one calmly instead
  // of asking the user to read out loud or look at a camera that isn't there.
  const state = await waitForState(client, () => true, AbortSignal.timeout(3_000)).catch(
    () => undefined,
  );
  const device = { voice: "microphone", face: "camera" } as const;
  const missing = (what: LessonKind) =>
    state !== undefined && !(what === "voice" ? microphoneOn(state) : cameraOn(state));
  if (missing("voice") && missing("face")) {
    p.note(
      "Varys learns your voice and face once a microphone and camera are on: `varys learn` does it then.",
    );
    return;
  }
  p.say(
    "About twenty seconds, so Varys knows it's you: a TV or a guest can't talk over you, and it can tell you from others on camera. It keeps numbers, never recordings or pictures.",
    "quiet",
  );
  for (const what of ["voice", "face"] as const) {
    if (missing(what)) {
      p.note(
        `Your ${what}: later, once a ${device[what]} is on. \`varys learn ${what}\` does it then.`,
      );
      continue;
    }
    const [first = "", ...rest] = lessonLines[what];
    p.say(first);
    for (const line of rest) p.say(line, "ink");
    const outcome = await lesson(p, client, what);
    const again = `\`varys learn ${what}\` tries again any time.`;
    if (outcome === skipped) p.note(`Skipped. ${again}`);
    else if (outcome instanceof Error) p.problem(outcome.message, again);
    else if (outcome.learned) p.done(outcome.text);
    else p.problem(outcome.text, again);
  }
}

/** One lesson, its progress shown live; an error comes back rather than thrown. */
async function lesson(
  p: Prompter,
  client: Pick<ControlClient, "learn" | "watch">,
  what: LessonKind,
): Promise<LessonResult | Error | typeof skipped> {
  let latest: LessonUpdate | undefined;
  let level = 0;
  const live = () => {
    const samples = Math.min(latest?.samples ?? 0, latest?.needed ?? 0);
    const dots = `${"●".repeat(samples)}${"○".repeat((latest?.needed ?? 0) - samples)}`;
    const note = latest?.note ?? (latest?.started ? lessonWaiting[what] : "Getting ready…");
    const bar = what === "voice" && latest?.started ? `  ${levelBar(p.paint, level)}` : "";
    return `${p.paint(dots, "brand")}  ${p.paint(note, "quiet")}${bar}`;
  };
  return p.wait(
    what === "voice" ? "Varys is listening" : "Varys is looking",
    async (signal) => {
      // The microphone's level, so the user sees Varys hears them.
      const levels = new AbortController();
      if (what === "voice") {
        void waitForState(
          client,
          () => false,
          AbortSignal.any([signal, levels.signal]),
          (state) => {
            level = state.levels.at(-1) ?? 0;
          },
        ).catch(() => {});
      }
      try {
        return await client.learn(
          { what },
          (update) => {
            latest = update;
          },
          signal,
        );
      } catch (error) {
        return error instanceof Error ? error : new Error(String(error));
      } finally {
        levels.abort();
      }
    },
    live,
  );
}

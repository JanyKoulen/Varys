import type { ControlClient } from "../../control/control-client.js";
import { type LessonKind, lessonLines, lessonWaiting } from "../../senses/lesson-words.js";
import type { LessonResult, LessonUpdate } from "../../senses/lessons.js";
import { type Prompter, skipped } from "./prompts.js";
import { cameraOn, levelBar, microphoneOn, waitForState } from "./varys-state.js";

/** Said whenever setup ends without knowing the user's voice, so nobody is surprised later. */
export const anyoneCanAnswer =
  "Until Varys knows your voice, anyone nearby can answer when it asks you something out loud, like whether to allow a step.";

/**
 * The last step of setup: about twenty seconds in which Varys learns the user's voice, from
 * three sentences read out loud, and their face, from a few seconds at the camera. Learning
 * them by chance as Varys goes can take days, and until it knows the voice, any voice nearby
 * answers its questions. Esc skips either. What `known` says Varys knows already is kept, e.g.
 * when setup runs again to change nothing.
 */
export async function learnYou(
  p: Prompter,
  client: Pick<ControlClient, "learn" | "watch" | "sensors">,
  options: { step: string; known?: Partial<Record<LessonKind, boolean>> },
): Promise<void> {
  p.heading("Teach Varys your voice and face", options.step);
  const known = (what: LessonKind) => options.known?.[what] === true;
  const kept = (what: LessonKind) =>
    p.done(`Varys knows your ${what} already. \`varys learn ${what}\` teaches it again.`);
  if (known("voice") && known("face")) {
    kept("voice");
    kept("face");
    return;
  }
  const running = await client.sensors().then(
    () => true,
    () => false,
  );
  if (!running) {
    p.note("Varys isn't running. Once it is, `varys learn` does this step.");
    if (!known("voice")) p.note(anyoneCanAnswer);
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
  const wanted = (["voice", "face"] as const).filter((what) => !known(what));
  if (wanted.every(missing)) {
    for (const what of ["voice", "face"] as const) if (known(what)) kept(what);
    const [only, other] = wanted;
    p.note(
      only !== undefined && other === undefined
        ? `Varys learns your ${only} once a ${device[only]} is on: \`varys learn ${only}\` does it then.`
        : "Varys learns your voice and face once a microphone and camera are on: `varys learn` does it then.",
    );
    if (!known("voice")) p.note(anyoneCanAnswer);
    return;
  }
  p.say(
    "About twenty seconds, so Varys knows it's you: only you can answer when it asks you something out loud, a TV or a guest can't talk over you, and it can tell you from others on camera. It keeps numbers, never recordings or pictures.",
    "quiet",
  );
  let voiceKnown = known("voice");
  for (const what of ["voice", "face"] as const) {
    if (known(what)) {
      kept(what);
      continue;
    }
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
    else if (outcome.learned) {
      p.done(outcome.text);
      if (what === "voice") voiceKnown = true;
    } else p.problem(outcome.text, again);
  }
  if (!voiceKnown) p.note(anyoneCanAnswer);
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

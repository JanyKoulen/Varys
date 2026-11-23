import type { ControlClient } from "../../../control/control-client.js";
import type { PlacesResponse, ViewState } from "../../../control/control-protocol.js";
import { defined } from "../../../core/defined.js";
import { errorMessage } from "../../../core/unknown.js";
import { deviceInSentence } from "../../../core/words.js";
import { lastTiming } from "../../trace-timing.js";
import { type Choice, type Prompter, skipped } from "../prompts.js";
import { levelBar, microphoneOn, speakerOn, waitForState } from "../varys-state.js";

/** What the sound check needs from the running Varys. */
export interface SoundCheckDependencies {
  client: Pick<ControlClient, "watch" | "say" | "ask" | "places" | "use">;
  /** Today's trace, where Varys times each answer; without it, no timings are shown. */
  readTrace?: () => Promise<string | undefined>;
  /** How long Varys listens for the answer to "Can you hear me?". */
  answerMs?: number;
  /** How long the answer's timing may take to reach the trace once it is said. */
  timingWaitMs?: number;
  /** How long `varys setup sound` waits for a Varys that may still be starting. */
  runningWaitMs?: number;
}

export interface SoundCheckOptions {
  /** The user's name, for Varys's question. */
  name?: string;
  /** The heading's step, e.g. "step 6 of 8"; none when it runs on its own. */
  step?: string;
  /** Quick setup: the microphone and speaker Varys picked, with no choice offered up front. */
  quick?: boolean;
  /** Whether a microphone and a speaker are on. */
  canListen: boolean;
  canSpeak: boolean;
  /** False when what hears "Hey Varys" didn't download. */
  hears?: boolean;
}

/** The first real question, whose answer says what Varys is for. */
const firstQuestion = "Hey Varys, what can you help me with?";

/** A level at or above this is someone talking, well above a quiet room's hum. */
const talkingLevel = 0.4;

const turnOn = "Open the console any time and click Start camera and microphone.";

type Place = PlacesResponse["places"][number];
type SoundRole = "microphone" | "speaker";
/** Another device for one side. */
type DevicePick = { role: SoundRole; id: string };
/** How a check of the sound went: it works, the user skipped it, or Varys couldn't do it. */
type Outcome = "works" | "failed" | typeof skipped;

/**
 * Setup's sound check. It shows the microphone and speaker Varys uses, has Varys ask out loud
 * whether the user hears it and shows what it heard back, and offers another microphone or
 * speaker when one side fails. Then the user asks a first real question and sees the words Varys
 * heard, its answer, and how fast each part of the answer came. Resolves true once Varys has
 * answered that question.
 */
export async function soundCheckStep(
  p: Prompter,
  deps: SoundCheckDependencies,
  options: SoundCheckOptions,
): Promise<boolean> {
  p.heading("Sound check", options.step);
  if (!options.canSpeak && !options.canListen) {
    p.note(`Varys needs a microphone and a speaker for this. ${turnOn}`);
    return false;
  }
  if (options.quick) await showDevices(p, deps.client);
  else await pickDevices(p, deps.client);
  const hearsWords = options.canListen && options.hears !== false;
  if (options.canSpeak) {
    const outcome = hearsWords
      ? await hearEachOther(p, deps, options)
      : await hearVarys(p, deps, options);
    if (outcome === skipped) p.note('Skipped. Say "Hey Varys" whenever you\'re ready.');
    if (outcome !== "works") return false;
  }
  if (!options.canListen) {
    p.note(`Varys can't hear you without a microphone. ${turnOn}`);
    return false;
  }
  if (options.hears === false) {
    p.problem(
      "Varys can't hear \"Hey Varys\" yet: what hears it didn't download.",
      "Run `varys setup` again once the download works; it keeps everything you set.",
    );
    return false;
  }
  return askFirstQuestion(p, deps, options.canSpeak);
}

/**
 * `varys setup sound`: the sound check on its own, on the Varys that runs, with every choice of
 * device offered. Resolves false when no Varys is running to check.
 */
export async function soundCheckAlone(
  p: Prompter,
  deps: SoundCheckDependencies,
  name: string | undefined,
): Promise<boolean> {
  const state = await waitForState(
    deps.client,
    () => true,
    AbortSignal.timeout(deps.runningWaitMs ?? 3_000),
  ).catch(() => undefined);
  if (state === undefined) return false;
  await soundCheckStep(p, deps, {
    ...defined({ name }),
    canListen: microphoneOn(state),
    canSpeak: speakerOn(state),
  });
  return true;
}

/** The place the view shows, the first, with the devices it uses and could use. */
async function currentPlace(client: SoundCheckDependencies["client"]): Promise<Place | undefined> {
  const places = await client.places().catch(() => []);
  return places[0];
}

const using = (place: Place | undefined, role: SoundRole) =>
  place?.using[role]?.name ?? `the ${role}`;

/** "Varys listens and speaks through …", or nothing when a side has no device on. */
function devicesLine(place: Place | undefined): string | undefined {
  const { microphone, speaker } = place?.using ?? {};
  if (microphone === undefined || speaker === undefined) return undefined;
  return microphone.id === speaker.id
    ? `Varys listens and speaks through ${deviceInSentence(microphone.name)}.`
    : `Varys listens with ${deviceInSentence(microphone.name)} and speaks through ${deviceInSentence(speaker.name)}.`;
}

async function showDevices(p: Prompter, client: SoundCheckDependencies["client"]): Promise<void> {
  const line = devicesLine(await currentPlace(client));
  if (line !== undefined) p.say(line);
}

/**
 * Custom setup: the devices Varys picked, and the others it could use, until the user keeps what
 * is there. A pick is kept for later starts too.
 */
async function pickDevices(p: Prompter, client: SoundCheckDependencies["client"]): Promise<void> {
  for (;;) {
    const place = await currentPlace(client);
    const line = devicesLine(place);
    if (line !== undefined) p.say(line);
    if (others(place, ["microphone", "speaker"]).length === 0) return;
    if (
      (await chooseDevice(p, client, place, ["microphone", "speaker"], "Use these")) !== "switched"
    ) {
      return;
    }
  }
}

/**
 * Varys asks "Can you hear me?" out loud and listens for the answer, which tests both ways at
 * once. Without an answer, the user says which side failed and may pick another device for it.
 */
async function hearEachOther(
  p: Prompter,
  deps: SoundCheckDependencies,
  options: SoundCheckOptions,
): Promise<Outcome> {
  const { client } = deps;
  const question = `Can you hear me${options.name === undefined ? "" : `, ${options.name}`}?`;
  p.say("The bar shows what Varys hears: low when you're quiet, jumping when you talk.", "quiet");
  for (;;) {
    p.say(`♪ Varys: "${question}"`, "speak");
    const level = followLevel(p, client);
    const answer = await p
      .wait(
        "Answer out loud",
        (signal) =>
          client
            .ask({ question, exact: true, timeoutMs: deps.answerMs ?? 12_000 }, signal)
            .catch((error: unknown) => new Error(errorMessage(error))),
        level.bar,
      )
      .finally(level.stop);
    if (answer === skipped) return skipped;
    if (answer instanceof Error) {
      p.problem(`Varys couldn't ask: ${answer.message}`);
      return "failed";
    }
    if (answer !== "") {
      p.done(`Varys heard you: "${answer}"`);
      return "works";
    }
    const side = await p.select<SoundRole>("Varys heard no answer. Did you hear it ask?", [
      { value: "microphone", label: "Yes, I heard Varys" },
      { value: "speaker", label: "No, I heard nothing" },
    ]);
    if (side === skipped) return skipped;
    const place = await currentPlace(client);
    if (side === "speaker") {
      p.problem(`No sound came from ${using(place, "speaker")}.`, "Check it's turned up.");
    } else if (level.loudest() < talkingLevel) {
      p.problem(`No sound reached Varys from ${using(place, "microphone")}: the bar stayed low.`);
    } else {
      p.problem(
        "Varys heard sound but couldn't make out words.",
        "`varys doctor` checks what turns speech into words.",
      );
    }
    if ((await chooseDevice(p, client, place, [side], "Ask again")) === skipped) return skipped;
  }
}

/** Without words to hear back, Varys says hi and the user says whether they heard it. */
async function hearVarys(
  p: Prompter,
  deps: SoundCheckDependencies,
  options: SoundCheckOptions,
): Promise<Outcome> {
  const { client } = deps;
  const hi = `Hi${options.name === undefined ? "" : ` ${options.name}`}, I'm Varys.`;
  for (;;) {
    p.say(`♪ Varys: "${hi}"`, "speak");
    try {
      await client.say({ text: hi });
    } catch (error) {
      p.problem(`Varys couldn't speak: ${errorMessage(error)}`);
      return "failed";
    }
    const heard = await p.select("Did you hear Varys say hi?", [
      { value: true, label: "Yes" },
      { value: false, label: "No" },
    ]);
    if (heard === skipped) return skipped;
    if (heard) return "works";
    const place = await currentPlace(client);
    p.problem(`No sound came from ${using(place, "speaker")}.`, "Check it's turned up.");
    if ((await chooseDevice(p, client, place, ["speaker"], "Say it again")) === skipped) {
      return skipped;
    }
  }
}

/** The devices `place` could use for `roles` besides the ones it uses, as choices. */
function others(place: Place | undefined, roles: SoundRole[]): Choice<DevicePick>[] {
  if (place === undefined) return [];
  return roles.flatMap((role) =>
    place.options[role]
      .filter((device) => device.id !== place.using[role]?.id)
      .map((device) => ({
        value: { role, id: device.id },
        label: `${role === "speaker" ? "Speak through" : "Listen with"} ${device.name}`,
      })),
  );
}

/**
 * Keep the devices as they are (`stay` names that choice, e.g. "Ask again"), or switch one of
 * `roles` to another device, which Varys keeps for later starts too.
 */
async function chooseDevice(
  p: Prompter,
  client: SoundCheckDependencies["client"],
  place: Place | undefined,
  roles: SoundRole[],
  stay: string,
): Promise<"stay" | "switched" | typeof skipped> {
  const picked = await p.select<DevicePick | undefined>("", [
    { value: undefined, label: stay },
    ...others(place, roles),
  ]);
  if (picked === skipped) return skipped;
  if (picked === undefined || place === undefined) return "stay";
  try {
    const choice = await client.use({ role: picked.role, device: picked.id, place: place.id });
    if (choice.device !== undefined) p.done(`Varys uses ${choice.device.name} now`);
  } catch (error) {
    p.problem(`Couldn't switch: ${errorMessage(error)}`);
  }
  return "switched";
}

/** The microphone's level while the user talks: the bar to show, and the loudest it got. */
function followLevel(p: Prompter, client: SoundCheckDependencies["client"]) {
  const stop = new AbortController();
  let latest = 0;
  let loudest = 0;
  void waitForState(
    client,
    () => false,
    stop.signal,
    (state) => {
      latest = state.levels.at(-1) ?? 0;
      loudest = Math.max(loudest, ...state.levels);
    },
  ).catch(() => {});
  return {
    bar: () => levelBar(p.paint, latest),
    loudest: () => loudest,
    stop: () => stop.abort(),
  };
}

/** What Varys is doing while the user asks, in a few words beside the level bar. */
const doing: Record<ViewState["voice"], string> = {
  "no mic": 'waiting for "Hey Varys"',
  ready: 'waiting for "Hey Varys"',
  listening: "listening",
  asking: "listening",
  working: "Claude is on it",
  speaking: "Varys is answering",
};

/**
 * The user asks a first real question. Once Varys has said its answer, shows the words it
 * heard, the answer, and how long each part took. Resolves false when the user skips.
 */
async function askFirstQuestion(
  p: Prompter,
  deps: SoundCheckDependencies,
  canSpeak: boolean,
): Promise<boolean> {
  const { client } = deps;
  const traced = (await deps.readTrace?.())?.length ?? 0;
  // Only what is said from now on counts, not the answer to "Can you hear me?" just before, which
  // can carry the same millisecond: the lines already there are what tells them apart.
  const key = (line: ViewState["conversation"][number]) => `${line.at} ${line.who} ${line.text}`;
  let earlier: Set<string> | undefined;
  const exchange = (state: ViewState) => {
    earlier ??= new Set(state.conversation.map(key));
    const lines = state.conversation.filter((line) => !earlier?.has(key(line)));
    const asked = lines.findIndex((line) => line.who === "you" && line.kind === undefined);
    const answer = lines
      .slice(asked + 1)
      .findLast((line) => line.who === "varys" && line.kind === undefined);
    return asked === -1 || answer === undefined ? undefined : { asked: lines[asked], answer };
  };
  p.say(`Now ask Varys something real. Say: "${firstQuestion}"`);
  let latest: ViewState | undefined;
  const live = () =>
    `${levelBar(p.paint, latest?.levels.at(-1) ?? 0)}  ${p.paint(doing[latest?.voice ?? "ready"], "quiet")}`;
  const answered = await p.wait(
    "Say it out loud",
    (signal) =>
      waitForState(
        client,
        // Its timing is traced once it has been said.
        (state) => exchange(state) !== undefined && state.voice !== "speaking",
        signal,
        (state) => {
          latest = state;
        },
      ),
    live,
  );
  if (answered === skipped) {
    p.note('Ask Varys anything whenever you like: start with "Hey Varys".');
    return false;
  }
  const { asked, answer } = exchange(answered) ?? {};
  if (asked !== undefined) p.done(`Varys heard: "${asked.text}"`);
  if (answer !== undefined) p.done(`Varys answered: "${answer.text}"`);
  const timing = canSpeak ? await answerTiming(deps, traced) : undefined;
  if (timing !== undefined) p.note(timing);
  return true;
}

/** How fast the answer came, from its timing in the trace written since `from`. */
async function answerTiming(
  deps: SoundCheckDependencies,
  from: number,
): Promise<string | undefined> {
  const { readTrace } = deps;
  if (readTrace === undefined) return undefined;
  const until = Date.now() + (deps.timingWaitMs ?? 3_000);
  for (;;) {
    const text = (await readTrace()) ?? "";
    // A shorter trace is a new day's file.
    const steps = lastTiming(text.length >= from ? text.slice(from) : text, "Claude's answer");
    if (steps !== undefined) return describeTiming(steps);
    if (Date.now() >= until) return undefined;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** "From when you stopped talking: Claude had your words at 0.4 s, …". */
export function describeTiming(steps: Map<string, number>): string | undefined {
  const parts = (
    [
      ["handed to Claude", "Claude had your words"],
      ["words", "its answer began"],
      ["sound", "you heard it"],
    ] as const
  ).flatMap(([step, words]) => {
    const seconds = steps.get(step);
    return seconds === undefined ? [] : [`${words} at ${seconds.toFixed(1)} s`];
  });
  if (parts.length === 0) return undefined;
  const listed =
    parts.length === 1 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
  return `From when you stopped talking: ${listed}.`;
}

import { readFileSync } from "node:fs";
import { z } from "zod";
import type { InboxResult } from "../agents/session-inbox.js";
import type { AgentRegistry } from "../chats/agent-registry.js";
import { askYesNo } from "../chats/approve.js";
import { spokenRecipients } from "../chats/recipients.js";
import { sendOkProblem, watchSchema } from "../control/control-protocol.js";
import type { ControlHandlers } from "../control/control-server.js";
import { defined } from "../core/defined.js";
import { placeOf, reservedEventNames, timestampNow, type VarysEvent } from "../core/events.js";
import { writePrivateFile } from "../core/files.js";
import { nearObjectEvents, objectEventWords } from "../core/objects.js";
import { personArrivedEvent } from "../core/people.js";
import type { FrameSource } from "../core/providers.js";
import { stoppedSound } from "../core/sounds.js";
import { errorCode, errorMessage } from "../core/unknown.js";
import type { Routine, Trigger } from "../routines/routine.js";
import { createSightings, type Sighting } from "../senses/sightings.js";
import {
  createWatches,
  defaultWatchMs,
  stoppedLookingMessage,
  type Watch,
  watchEventProblem,
  watchMessage,
} from "../senses/watches.js";
import type { Places } from "../server/places.js";
import type { OneSend } from "./approvals.js";

// "Tell me when the doorbell rings": an agent or a script waits once for something Varys can
// sense. Nothing runs and no tokens are used until it happens; then Varys says the line it was
// given, tells the session that waited, and runs what it was asked to do then as a routine of
// its own, once. src/senses/watches.ts keeps the list.
//
// "When Anna gets here, text her the door's open": the run's send would be asked out loud then,
// and with the user out nobody answers. Asked for (`sendOk`), Varys asks the user now instead,
// and only their spoken yes lets that one message go out unasked (src/app/approvals.ts).

/** How long the run a wait starts may take: as long as a spoken request's. */
const actionTimeoutMs = 5 * 60_000;

export interface WaitsParts {
  /** Which sound an event name is, for `when`, e.g. "Microwave oven" for `microwave_oven`. */
  sounds?: {
    heardAs(name: string): string | undefined;
    soundsNear(name: string): string[];
  };
  places?: Pick<Places, "list">;
  /** The names of the people the user named, for `when` on one arriving, e.g. `anna_arrived`. */
  people?: () => readonly string[];
  agents: Pick<AgentRegistry, "get">;
  /** Writes words to an open session's inbox. */
  deliverTo: (inbox: string, text: string) => Promise<InboxResult>;
  speak: (text: string, deviceId?: string) => Promise<void>;
  /**
   * Runs a wait's action as a routine, once, for the event that fired it. Its greeting, the
   * wait's line, is said the moment it starts, and what it answers after, as a routine's is.
   * `about` names it in the recent events. With `sendOk`, the wait the user let send its one
   * message unasked and to whom, the run may send once to them without asking.
   */
  act: (routine: Routine, event: VarysEvent, about: string, sendOk?: OneSend) => Promise<unknown>;
  /**
   * Asks the user out loud, word for word, and resolves with their answer in their own voice, ""
   * for none. Unset, Varys can't ask, so no wait's message goes out unasked.
   */
  ask?: (question: string, signal?: AbortSignal) => Promise<string>;
  /** The event as the log says it; with `words: false`, without what came with it. */
  describe: (event: VarysEvent, options?: { words?: boolean }) => string;
  nameOf: (deviceId: string) => string;
  /** The time of day as the session is told it, e.g. "18:04:31". */
  clock: () => string;
  log: (line: string) => void;
  /** Detail the log leaves out, such as each look a wait to see something takes. */
  trace?: (line: string) => void;
  now: () => number;
  /** Where the waits are kept, so they outlast a restart of Varys. Unset keeps them in memory. */
  file?: string;
  /**
   * For waits to see something described in words: the places' cameras, the agent that says
   * whether a frame shows it, and the bus a sighting is published on. Unset, Varys can't look.
   */
  sight?: {
    frames: FrameSource;
    judge: (see: string, place: string) => Promise<boolean>;
    publish: (event: VarysEvent) => void;
  };
}

export interface Waits {
  when: ControlHandlers["when"];
  list: ControlHandlers["watches"];
  cancel: NonNullable<ControlHandlers["cancelWhen"]>;
  /** The event names waited for now, so the microphones listen for any that is a sound. */
  events(): string[];
  /** Something happened: each wait for it is kept, and said and told in the background. */
  happened(event: VarysEvent): void;
  /** Once the waits are written down, e.g. before Varys stops. */
  saved(): Promise<void>;
  /** Samples the cameras of the waits to see something, and asks about a changed picture. */
  look(): Promise<void>;
}

/** What a wait for `event` would run on, were it a routine. */
function triggerFor(event: string): Trigger {
  return event === "person_entered" || event === "person_left"
    ? { on: event }
    : { on: "event", event };
}

/** What a wait is for, after "when": "doorbell happens" or "it sees a package by the door". */
function happening(watch: Pick<Watch, "event" | "see">): string {
  return watch.see === undefined ? `${watch.event} happens` : `it sees ${watch.see}`;
}

/** What the run of a wait the user let send its message to `to` is told. */
function sendOkNote(to: readonly string[]): string {
  return `When this wait was set, the user said yes out loud to the one message these instructions describe going out then without asking them again, to ${to.join(", ")} only. So send that message, once, without asking, as a new message addressed to exactly them by that address or number: a send to anyone else, or one into a thread or draft, is asked out loud. Anything else that needs their yes, above all paying or ordering, and also deleting, pushing or a second message, still needs it out loud.`;
}

/**
 * A wait's action as a routine: the default agent with the user's own tools, a camera frame from
 * where it happened, and the wait's place for what happens nowhere in particular. Only a caller
 * that already has the user's own tools may give one (src/mcp/tools.ts, `varys when`).
 */
function actionRoutine(watch: Watch & { action: string }): Routine {
  const asked = `Earlier, ${watch.by} asked Varys to do this once when ${happening(watch)}, and it just did:\n${watch.action}`;
  return {
    name: `when-${watch.event}-${watch.id}`,
    trigger: triggerFor(watch.event),
    instructions:
      watch.sendOk === true && watch.sendTo !== undefined
        ? `${asked}\n\n${sendOkNote(watch.sendTo)}`
        : asked,
    tools: [{ kind: "user" }],
    attachFrame: {},
    // The greeting is said the moment it starts, and the agent is told so.
    ...defined({ place: watch.place, greeting: watch.say }),
    cooldownMs: 0,
    timeoutMs: actionTimeoutMs,
    enabled: true,
  };
}

/**
 * What Varys senses an event as: someone the user named arriving, a thing coming into or leaving
 * the view, a sound, or a sound stopping. Undefined for a name it can't sense.
 */
type Sensed = { person: string } | { thing: string } | { sound: string; stops: boolean };

function sensedAs(event: string, parts: Pick<WaitsParts, "people" | "sounds">): Sensed | undefined {
  const person = parts.people?.().find((name) => personArrivedEvent(name) === event);
  if (person !== undefined) return { person };
  const thing = objectEventWords(event);
  if (thing !== undefined) return { thing };
  const hears = parts.sounds?.heardAs(event);
  if (hears !== undefined) return { sound: hears, stops: false };
  const sound = stoppedSound(event);
  const stops = sound === undefined ? undefined : parts.sounds?.heardAs(sound);
  return stops === undefined ? undefined : { sound: stops, stops: true };
}

/** When it happens, in words the user knows: "When Anna gets here", "When I hear the doorbell". */
function momentWords(watch: Pick<Watch, "event" | "see">, parts: WaitsParts): string {
  const { event, see } = watch;
  if (see !== undefined) return `When I see ${see}`;
  if (event === "person_entered") return "When someone comes in";
  if (event === "person_left") return "When the room empties";
  const sensed = sensedAs(event, parts);
  if (sensed === undefined) return `When ${event.replace(/[_-]+/g, " ")} happens`;
  if ("person" in sensed) return `When ${sensed.person} gets here`;
  if ("thing" in sensed) return `When I see ${sensed.thing}`;
  const sound = sensed.sound.toLowerCase();
  return sensed.stops ? `When the ${sound} stops` : `When I hear the ${sound}`;
}

/** What Varys keeps an eye or an ear out for while something waits for `event`. */
function lookoutFor(event: string, parts: WaitsParts): string | undefined {
  const sensed = sensedAs(event, parts);
  if (sensed === undefined) return undefined;
  if ("person" in sensed) return `watching for ${sensed.person}`;
  if ("thing" in sensed) return `watching for ${sensed.thing}`;
  return sensed.stops ? `listening for ${sensed.sound} to stop` : `listening for ${sensed.sound}`;
}

/** A sentence, ending as one does, for saying out loud. */
function sentence(text: string): string {
  const said = text.trim().replace(/\s+/g, " ");
  return /[.!?]$/.test(said) ? said : `${said}.`;
}

/** The waits kept in `file`, or none when there is no file or it can't be read. */
function savedWaits(file: string, log: (line: string) => void): Watch[] {
  let reason: string;
  try {
    const parsed = z.array(watchSchema).safeParse(JSON.parse(readFileSync(file, "utf8")));
    if (parsed.success) return parsed.data;
    reason = "it isn't a list of waits";
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    reason = errorMessage(error);
  }
  log(`couldn't read the waits from before, so they are dropped: ${reason}`);
  return [];
}

export function createWaits(parts: WaitsParts): Waits {
  const { log, file } = parts;
  /** Writes, one after another, so the last one written is the list as it is now. */
  let saving = Promise.resolve();
  const save = (list: readonly Watch[]) => {
    if (file === undefined) return;
    const text = `${JSON.stringify(list, null, 2)}\n`;
    saving = saving
      .then(() => writePrivateFile(file, text))
      .catch((error: unknown) => log(`couldn't keep the waits: ${errorMessage(error)}`));
  };
  const saved = file === undefined ? [] : savedWaits(file, log);
  const watches = createWatches({ now: parts.now, saved, onChange: save });
  for (const watch of watches.list()) {
    log(`still waiting for ${watch.event} for ${watch.by}, as before Varys restarted`);
  }

  // A yes is published as an event of the wait's name, so it fires like any other wait and the
  // recent events and routines see it too.
  const { sight } = parts;
  const sightings =
    sight === undefined
      ? undefined
      : createSightings({
          wanted: () =>
            watches
              .list()
              .flatMap(({ id, event, see, place }) =>
                see === undefined || place === undefined ? [] : [{ id, event, see, place }],
              ),
          frames: sight.frames,
          judge: sight.judge,
          seen: (sighting: Sighting) =>
            sight.publish({
              type: "custom",
              name: sighting.event,
              source: "camera",
              data: sighting.see,
              deviceId: sighting.place,
              at: timestampNow(),
            }),
          gaveUp: (sighting, failing) => {
            stoppedLooking(sighting.id, failing).catch((error: unknown) =>
              log(`couldn't say Varys stopped looking: ${errorMessage(error)}`),
            );
          },
          nameOf: parts.nameOf,
          log,
          trace: parts.trace ?? (() => {}),
          now: parts.now,
        });

  async function look(): Promise<void> {
    await sightings?.look().catch((error: unknown) => log(`couldn't look: ${errorMessage(error)}`));
  }

  /**
   * The place a wait to see something looks in: the one asked for, or the only place with a
   * camera on. Throws, in words for the agent, when there is none to look through.
   */
  function lookingIn(place: string | undefined): string {
    if (sightings === undefined) {
      throw new Error(
        "Varys has no agent of its own to look with, so it can't wait to see something. `varys setup --agent claude-code` (or codex) gives it one.",
      );
    }
    const cameras = (parts.places?.list() ?? []).filter((each) => each.using.camera !== undefined);
    const names = cameras.map((each) => each.name).join(" and ");
    if (place !== undefined) {
      if (cameras.some((each) => each.id === place)) return place;
      const others =
        cameras.length === 0 ? "" : `; ${names} ${cameras.length === 1 ? "has" : "have"} one`;
      throw new Error(
        `${parts.nameOf(place)} has no camera on, so Varys can't look there${others}.`,
      );
    }
    const only = cameras.length === 1 ? cameras[0] : undefined;
    if (only !== undefined) return only.id;
    if (cameras.length === 0) {
      throw new Error(
        "No camera is on, so Varys can't look for it. `varys camera on` turns on the computer's own.",
      );
    }
    throw new Error(`Give a place to look in: ${names} have cameras on.`);
  }

  /** For a name Varys can't sense, the closest it can: `cell_phone_appeared` for `phone_appeared`. */
  function namesNear(event: string): string[] {
    if (reservedEventNames.includes(event) || event === "lights_on") return [];
    const sounds = parts.sounds?.soundsNear(event) ?? [];
    const things = nearObjectEvents(event);
    const thingFirst = /_(appeared|appears|arrived|arrives|seen|gone|left|leaves)$/.test(event);
    return (thingFirst ? [...things, ...sounds] : [...sounds, ...things]).slice(0, 3);
  }

  /**
   * Asks the user out loud whether the message a wait's action sends may go out then without
   * asking them again, once more if the answer is unclear. Only a clear yes is a yes.
   */
  async function sendOkAsked(
    watch: Pick<Watch, "event" | "see">,
    action: string,
    to: readonly string[],
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    const ask = parts.ask;
    if (ask === undefined) {
      log(`couldn't ask whether its message may go out unasked when ${happening(watch)}`);
      return false;
    }
    const { decision } = await askYesNo(
      (question) => ask(question, signal),
      [
        `${momentWords(watch, parts)}, I'll do this: ${sentence(action)} Should that message to ${spokenRecipients(to)} go out then without asking you again?`,
        `Just to check: should that message to ${spokenRecipients(to)} go out then without asking you again? Yes or no?`,
      ],
      signal,
    );
    const outcome =
      decision === "allow"
        ? "the user said yes"
        : decision === "deny"
          ? "the user said no"
          : "no clear answer, so it will be asked then";
    log(`asked whether its message may go out unasked when ${happening(watch)}: ${outcome}`);
    return decision === "allow";
  }

  /**
   * A wait to see something stopped looking without seeing it: the session that waited is told,
   * or else the user hears it, once, so nobody counts on a wait that is gone.
   */
  async function stoppedLooking(id: string, failing: string | undefined): Promise<void> {
    const watch = watches.list().find((each) => each.id === id);
    if (watch?.see === undefined || !watches.cancel(id)) return;
    const session = watch.agent === undefined ? undefined : parts.agents.get(watch.agent.id);
    if (session?.socket !== undefined && session.state !== "ended") {
      const message = stoppedLookingMessage({ ...watch, see: watch.see }, failing);
      if ((await parts.deliverTo(session.socket, message)).sent) {
        log(`told ${watch.agent?.name} that Varys stopped looking for ${watch.see}`);
        return;
      }
    }
    const why = failing === undefined ? "" : ": I couldn't get an answer about the camera";
    await parts.speak(`I've stopped looking for ${watch.see}${why}.`, watch.place);
  }

  /** What was waited for happened: say the line, tell the session that waited, and act. */
  async function keep(watch: Watch, event: VarysEvent): Promise<void> {
    const where = placeOf(event) ?? watch.place;
    const session = watch.agent === undefined ? undefined : parts.agents.get(watch.agent.id);
    log(`${watch.event} happened, which ${watch.by} was waiting for`);
    const telling =
      session?.socket === undefined || session.state === "ended"
        ? undefined
        : parts.deliverTo(
            session.socket,
            watchMessage(
              watch,
              parts.describe(event, { words: false }),
              parts.clock(),
              event.type === "custom" ? event.data : undefined,
            ),
          );
    const acting =
      watch.action === undefined
        ? undefined
        : parts.act(
            actionRoutine({ ...watch, action: watch.action }),
            event,
            `what ${watch.by} asked Varys to do when ${happening(watch)}`,
            watch.sendOk === true && watch.sendTo !== undefined
              ? { about: `the wait for ${watch.event}`, to: watch.sendTo }
              : undefined,
          );
    // Said now and as asked: it is about this moment, whoever is in the room. A run says it
    // itself, as its greeting.
    if (watch.say !== undefined && acting === undefined) await parts.speak(watch.say, where);
    await reported(watch, telling);
    await acting;
  }

  /** Logs whether the session that waited was told. */
  async function reported(watch: Watch, telling: Promise<InboxResult> | undefined): Promise<void> {
    if (watch.agent === undefined) return;
    const sent = await telling;
    if (sent?.sent === true) log(`told ${watch.agent.name} that ${watch.event} happened`);
    else log(`couldn't tell ${watch.agent.name} that ${watch.event} happened: it has closed`);
  }

  return {
    async when(request, signal) {
      // By its id or its name, as `now` shows places and the other senses take them.
      const known = parts.places?.list();
      const wanted = request.place?.toLowerCase();
      const found = known?.find(
        (place) => place.id === request.place || place.name.toLowerCase() === wanted,
      );
      if (request.place !== undefined && known !== undefined && found === undefined) {
        throw new Error(
          `There is no place called ${request.place}; there is ${known.map((place) => place.id).join(", ")}.`,
        );
      }
      const see = request.see;
      const lookIn = see === undefined ? undefined : lookingIn(found?.id ?? request.place);
      const place = lookIn ?? found?.id ?? request.place;
      const by = request.agent?.name ?? request.by ?? "a script";
      const lookout =
        lookIn === undefined
          ? lookoutFor(request.event, parts)
          : `looking for ${see} in ${parts.nameOf(lookIn)} each time the picture there changes`;
      const near = lookout === undefined ? namesNear(request.event) : [];
      // Only the user's own yes, said now, lets the message go out unasked then.
      let sendOk = false;
      const sendTo = request.sendTo?.map((each) => each.trim());
      if (request.sendOk === true) {
        const problem = sendOkProblem(request.action, sendTo) ?? watchEventProblem(request.event);
        if (problem !== undefined) throw new Error(problem);
        const action = request.action?.trim() ?? "";
        sendOk = await sendOkAsked({ event: request.event, see }, action, sendTo ?? [], signal);
      }
      const watch = watches.add({
        event: request.event,
        lookout,
        ...defined({
          near: near.length === 0 ? undefined : near,
          see,
          sendOk: sendOk ? (true as const) : undefined,
          sendTo: sendOk ? sendTo : undefined,
        }),
        place,
        say: request.say,
        action: request.action,
        agent: request.agent,
        by,
        withinMs: request.withinMs ?? defaultWatchMs,
      });
      const hours = Math.round(((watch.until - parts.now()) / 3_600_000) * 10) / 10;
      const where = watch.place === undefined ? "" : ` in ${parts.nameOf(watch.place)}`;
      const senses = lookout === undefined ? "" : ` (${lookout})`;
      const acts =
        watch.action === undefined
          ? ""
          : watch.sendOk === true
            ? ", to act then and send its message without asking again"
            : ", to act then";
      log(`waiting for ${watch.event}${senses}${where} for ${by}${acts}, up to ${hours} h`);
      // It may be there already: the first look asks at once, whatever the picture.
      if (see !== undefined) void look();
      return watch;
    },

    list: async () => watches.list(),

    async cancel(event) {
      const stopped = watches.stop(event);
      for (const watch of stopped) log(`stopped waiting for ${watch.event} for ${watch.by}`);
      return stopped;
    },

    events: () => watches.list().map((watch) => watch.event),

    saved: () => saving,

    look,

    happened(event) {
      for (const watch of watches.fire(event)) {
        keep(watch, event).catch((error: unknown) =>
          log(`couldn't follow up on ${watch.event}: ${errorMessage(error)}`),
        );
      }
    },
  };
}

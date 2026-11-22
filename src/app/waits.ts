import { readFileSync } from "node:fs";
import { z } from "zod";
import type { InboxResult } from "../agents/session-inbox.js";
import type { AgentRegistry } from "../chats/agent-registry.js";
import { watchSchema } from "../control/control-protocol.js";
import type { ControlHandlers } from "../control/control-server.js";
import { defined } from "../core/defined.js";
import { placeOf, reservedEventNames, type VarysEvent } from "../core/events.js";
import { writePrivateFile } from "../core/files.js";
import { nearObjectEvents, objectEventWords } from "../core/objects.js";
import { stoppedSound } from "../core/sounds.js";
import { errorCode, errorMessage } from "../core/unknown.js";
import { createWatches, defaultWatchMs, type Watch, watchMessage } from "../senses/watches.js";
import type { Places } from "../server/places.js";

// "Tell me when the doorbell rings": an agent or a script waits once for something Varys can
// sense. Nothing runs and no tokens are used until it happens; then Varys says the line it was
// given and tells the session that waited. src/senses/watches.ts keeps the list.

export interface WaitsParts {
  /** Which sound an event name is, for `when`, e.g. "Microwave oven" for `microwave_oven`. */
  sounds?: {
    heardAs(name: string): string | undefined;
    soundsNear(name: string): string[];
  };
  places?: Pick<Places, "list">;
  agents: Pick<AgentRegistry, "get">;
  /** Writes words to an open session's inbox. */
  deliverTo: (inbox: string, text: string) => Promise<InboxResult>;
  speak: (text: string, deviceId?: string) => Promise<void>;
  /** The event as the log says it. */
  describe: (event: VarysEvent) => string;
  nameOf: (deviceId: string) => string;
  /** The time of day as the session is told it, e.g. "18:04:31". */
  clock: () => string;
  log: (line: string) => void;
  now: () => number;
  /** Where the waits are kept, so they outlast a restart of Varys. Unset keeps them in memory. */
  file?: string;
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

  /** What Varys keeps an eye or an ear out for while something waits for `event`. */
  function lookoutFor(event: string): string | undefined {
    const sees = objectEventWords(event);
    if (sees !== undefined) return `watching for ${sees}`;
    const hears = parts.sounds?.heardAs(event);
    if (hears !== undefined) return `listening for ${hears}`;
    const sound = stoppedSound(event);
    const stops = sound === undefined ? undefined : parts.sounds?.heardAs(sound);
    return stops === undefined ? undefined : `listening for ${stops} to stop`;
  }

  /** For a name Varys can't sense, the closest it can: `cell_phone_appeared` for `phone_appeared`. */
  function namesNear(event: string): string[] {
    if (reservedEventNames.includes(event) || event === "lights_on") return [];
    const sounds = parts.sounds?.soundsNear(event) ?? [];
    const things = nearObjectEvents(event);
    const thingFirst = /_(appeared|appears|arrived|arrives|seen|gone|left|leaves)$/.test(event);
    return (thingFirst ? [...things, ...sounds] : [...sounds, ...things]).slice(0, 3);
  }

  /** What was waited for happened: say the line, and tell the session that waited. */
  async function keep(watch: Watch, event: VarysEvent): Promise<void> {
    const where = placeOf(event) ?? watch.place;
    const session = watch.agent === undefined ? undefined : parts.agents.get(watch.agent.id);
    log(`${watch.event} happened, which ${watch.by} was waiting for`);
    const telling =
      session?.socket === undefined || session.state === "ended"
        ? undefined
        : parts.deliverTo(
            session.socket,
            watchMessage(watch, parts.describe(event), parts.clock()),
          );
    // Said now and as asked: it is about this moment, whoever is in the room.
    if (watch.say !== undefined) await parts.speak(watch.say, where);
    if (watch.agent === undefined) return;
    const sent = await telling;
    if (sent?.sent === true) log(`told ${watch.agent.name} that ${watch.event} happened`);
    else log(`couldn't tell ${watch.agent.name} that ${watch.event} happened: it has closed`);
  }

  return {
    async when(request) {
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
      const place = found?.id ?? request.place;
      const by = request.agent?.name ?? request.by ?? "a script";
      const lookout = lookoutFor(request.event);
      const near = lookout === undefined ? namesNear(request.event) : [];
      const watch = watches.add({
        event: request.event,
        ...defined({ lookout }),
        ...(near.length === 0 ? {} : { near }),
        ...defined({ place, say: request.say, agent: request.agent }),
        by,
        withinMs: request.withinMs ?? defaultWatchMs,
      });
      const hours = Math.round(((watch.until - parts.now()) / 3_600_000) * 10) / 10;
      const where = watch.place === undefined ? "" : ` in ${parts.nameOf(watch.place)}`;
      const senses = lookout === undefined ? "" : ` (${lookout})`;
      log(`waiting for ${watch.event}${senses}${where} for ${by}, up to ${hours} h`);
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

    happened(event) {
      for (const watch of watches.fire(event)) {
        keep(watch, event).catch((error: unknown) =>
          log(`couldn't follow up on ${watch.event}: ${errorMessage(error)}`),
        );
      }
    },
  };
}

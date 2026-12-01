import { readFile } from "node:fs/promises";
import { z } from "zod";
import { parseApproval } from "../chats/approve.js";
import { writePrivateFile } from "../core/files.js";
import { errorMessage } from "../core/unknown.js";
import { type FoundDevice, foundNotInUse, type Places, type Role } from "../server/places.js";

// A device new to the home, such as a speaker plugged in today, is offered once, out loud, right
// after a conversation: "By the way, I see a new Google Home Mini on the Wi-Fi, called Kitchen.
// Want me to talk through it?" Varys remembers every device it has found, so what was already
// there is never offered: the devices it finds in its first minutes are the home's, and so is
// any it uses. A yes uses the device, a no is kept, and a question nobody answered is asked once
// more another day. Home Assistant does the same with discovered devices and its Ignore.

/** The first minutes Varys runs, in which every device it finds is taken as the home's own. */
const LEARNING_MS = 10 * 60_000;
/** At most this many asks about one device: once, and once more if nobody answered. */
const MAX_ASKS = 2;
/** How long after an unanswered ask about a device it is asked again. */
const ASK_AGAIN_MS = 20 * 60 * 60_000;
/** At most one offer in this long, whatever the device. */
const BETWEEN_OFFERS_MS = 60 * 60_000;
/** How long the user has to answer. */
const ANSWER_MS = 15_000;
/** A pause after a conversation ends, so the offer isn't said over its last words. */
const AFTER_CONVERSATION_MS = 1500;

const knownDevice = z.object({
  name: z.string(),
  /** When Varys first found it. */
  seen: z.number(),
  /** It was there before, or the user uses it: never offered. */
  home: z.boolean().exactOptional(),
  asked: z.number().int().exactOptional(),
  askedAt: z.number().exactOptional(),
  answer: z.enum(["yes", "no"]).exactOptional(),
});

const knownFile = z.object({
  /** How much of the first minutes is left, in which what Varys finds is the home's. */
  learningMs: z.number(),
  lastOfferAt: z.number().exactOptional(),
  devices: z.record(z.string(), knownDevice),
});

type Known = z.infer<typeof knownFile>;

export interface NewDevicesParts {
  places: Pick<Places, "list" | "choose">;
  /** Asks out loud on the device and resolves to what the user answered, "" for nothing. */
  ask: (question: string, deviceId: string, timeoutMs: number) => Promise<string>;
  say: (text: string, deviceId: string) => Promise<void>;
  /** Where Varys keeps the devices it knows, e.g. ~/.varys/known-devices.json. */
  file: string;
  log: (line: string) => void;
  now?: () => number;
  /** The pause after a conversation; tests take none. */
  pauseMs?: number;
}

/** The file in Varys's folder that keeps the devices it knows. */
export const KNOWN_DEVICES_FILE = "known-devices.json";

async function readKnown(file: string): Promise<Known> {
  const text = await readFile(file, "utf8").catch(() => undefined);
  const parsed = text === undefined ? undefined : knownFile.safeParse(safeJson(text));
  return parsed?.success === true ? parsed.data : { learningMs: LEARNING_MS, devices: {} };
}

/**
 * Takes these devices as the home's, never to be offered: setup shows them and the user picks
 * what to use there. One the user already said yes or no to keeps the answer.
 */
export async function knownAtHome(
  file: string,
  devices: readonly { id: string; name: string }[],
  now = Date.now(),
): Promise<void> {
  const known = await readKnown(file);
  for (const device of devices) {
    const entry = known.devices[device.id];
    if (entry === undefined)
      known.devices[device.id] = { name: device.name, seen: now, home: true };
    else if (entry.answer === undefined) entry.home = true;
  }
  await writePrivateFile(file, `${JSON.stringify(known, null, 2)}\n`);
}

export interface NewDevices {
  /** Notes the devices found now; call it every minute or so. */
  look(): Promise<void>;
  /** A conversation on the device ended: offers one new device found, if any is due. */
  afterConversation(deviceId: string): Promise<void>;
}

/** "a Google Home Mini", "an Echo", "a new speaker" when it doesn't say what it is. */
function whatItIs(model: string | undefined): string {
  if (model === undefined) return "a new speaker";
  return `${/^[aeiou]/i.test(model) ? "an" : "a"} new ${model}`;
}

/** What Varys would do with it, said in the question and the answer. */
const doing: Record<Role, string> = {
  speaker: "talk through",
  camera: "watch through",
  microphone: "listen through",
};

export function createNewDevices(parts: NewDevicesParts): NewDevices {
  const now = parts.now ?? Date.now;
  let known: Known | undefined;
  /** When this run last looked, so only time Varys runs counts toward its first minutes. */
  let lookedAt: number | undefined;
  let offering = false;

  const load = async (): Promise<Known> => {
    known ??= await readKnown(parts.file);
    return known;
  };
  const save = async () => {
    if (known === undefined) return;
    await writePrivateFile(parts.file, `${JSON.stringify(known, null, 2)}\n`).catch(
      (error: unknown) =>
        parts.log(`couldn't keep the devices Varys knows: ${errorMessage(error)}`),
    );
  };

  /** Takes in what the places have now: new devices noted, those in use the home's. */
  const update = async (): Promise<FoundDevice[]> => {
    const state = await load();
    const at = now();
    if (lookedAt !== undefined) state.learningMs = Math.max(0, state.learningMs - (at - lookedAt));
    lookedAt = at;
    const learning = state.learningMs > 0;
    const places = parts.places.list();
    const offerable = foundNotInUse(places);
    const offered = new Set(offerable.map((device) => device.id));
    let changed = false;
    for (const place of places) {
      for (const role of ["speaker", "camera", "microphone"] as const) {
        for (const device of place.options[role]) {
          if (device.found !== true) continue;
          const entry = state.devices[device.id];
          // Found while Varys learns the home, or in use: the home's own.
          const home = learning || !offered.has(device.id);
          if (entry === undefined) {
            state.devices[device.id] = {
              name: device.name,
              seen: at,
              ...(home ? { home: true } : {}),
            };
            if (!home) parts.log(`found ${device.name}, new on the network`);
            changed = true;
          } else if (home && entry.home !== true && entry.answer === undefined) {
            entry.home = true;
            changed = true;
          }
        }
      }
    }
    if (changed || learning) await save();
    return offerable;
  };

  return {
    async look() {
      await update();
    },

    async afterConversation(deviceId) {
      if (offering) return;
      offering = true;
      try {
        await new Promise((resolve) => {
          // Varys stopping doesn't wait for it.
          setTimeout(resolve, parts.pauseMs ?? AFTER_CONVERSATION_MS).unref?.();
        });
        const offerable = await update();
        const state = await load();
        const at = now();
        if (state.lastOfferAt !== undefined && at - state.lastOfferAt < BETWEEN_OFFERS_MS) return;
        const device = offerable.find((each) => {
          const entry = state.devices[each.id];
          return (
            entry !== undefined &&
            entry.home !== true &&
            entry.answer === undefined &&
            (entry.asked ?? 0) < MAX_ASKS &&
            (entry.askedAt === undefined || at - entry.askedAt >= ASK_AGAIN_MS)
          );
        });
        const entry = device === undefined ? undefined : state.devices[device.id];
        const role = device?.roles[0];
        if (device === undefined || entry === undefined || role === undefined) return;
        entry.asked = (entry.asked ?? 0) + 1;
        entry.askedAt = at;
        state.lastOfferAt = at;
        await save();
        parts.log(`offering ${device.name}, new on the network`);
        const answer = parseApproval(
          await parts.ask(
            `By the way, I see ${whatItIs(device.model)} on the Wi-Fi, called ${device.name}. Want me to ${doing[role]} it?`,
            deviceId,
            ANSWER_MS,
          ),
        );
        if (answer === "unclear") {
          parts.log(`no clear answer about ${device.name}; Varys may ask once more another day`);
          return;
        }
        if (answer === "deny") {
          entry.answer = "no";
          await save();
          parts.log(`won't offer ${device.name} again`);
          await parts.say("Okay, I'll leave it.", deviceId);
          return;
        }
        entry.answer = "yes";
        entry.home = true;
        await save();
        const choice = await parts.places.choose(role, device.id, device.place);
        if (choice.ready) {
          await parts.say(`Okay, I'll ${doing[role]} ${device.name} from now on.`, deviceId);
        } else {
          await parts.say(
            `Okay, I'll ${doing[role]} ${device.name} as soon as it's ready.`,
            deviceId,
          );
        }
      } catch (error) {
        parts.log(`offering a new device failed: ${errorMessage(error)}`);
      } finally {
        offering = false;
      }
    },
  };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

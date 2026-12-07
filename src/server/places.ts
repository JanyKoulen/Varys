import type { AudioSink, AudioSource, FrameSource, Pcm16Mono16k } from "../core/providers.js";
import { errorMessage } from "../core/unknown.js";
import { COMPUTER_AUDIO_DEVICE_ID } from "../sensors/computer-audio.js";
import {
  ECHO_TAIL_MS,
  type FrameStats,
  type SensorStatus,
  type SpeakingSignal,
} from "../sensors/hub.js";
import { MAC_AUDIO_DEVICE_ID } from "../sensors/mac-audio.js";
import { COMPUTER_DEVICE_ID } from "../sensors/protocol.js";
import { createHearsBest, type HearsBest } from "./hears-best.js";
import { createWhereabouts, staleMs } from "./whereabouts.js";

// Places: which device hears, sees and speaks where. Every device belongs to a place ("home" unless
// config.json says more), and each place has one microphone, one camera and one speaker in use. A
// role the user hasn't picked is filled automatically from what is connected; the speaker follows
// the microphone that heard the user, so Varys answers where it was spoken to. Once Varys knows
// where the user is (see whereabouts.ts), the speaker beside them speaks, even over one they
// picked, after they move there. The user picks a device by voice, with `varys use` or in the
// console. With no microphone picked and several on, a place listens to each and uses the one
// that hears a sound best (see hears-best.ts).

/** What a device does for a place: hears (microphone), sees (camera) or speaks (speaker). */
export const roles = ["microphone", "camera", "speaker"] as const;
export type Role = (typeof roles)[number];

/** One place from config.json. Devices and choices name a device by its name or id. */
export interface PlaceSettings {
  /** Devices that belong to the place; "all" for every device. */
  devices: "all" | string[];
  /** Project folders sessions started from this place may reach. */
  folders: "all" | string[];
  /** The device picked for each role; unset means Varys picks one that is connected. */
  microphone?: string;
  camera?: string;
  speaker?: string;
}

export interface PoolDevice {
  id: string;
  name: string;
  /**
   * Whether the device names itself and its name may change, e.g. a Cast speaker renamed in the
   * Google Home app: a pick keeps its id then, which stays.
   */
  namedByDevice?: boolean;
  /** Whether Varys found it on the network by itself, rather than the user adding or pairing it. */
  found?: boolean;
  /** What it is, when it says: "TV", "Google Home Mini". */
  model?: string;
}

export interface PlaceState {
  id: string;
  /** How logs and the console name it. */
  name: string;
  /**
   * The device picked for each role, by its name when config.json keeps its id and Varys knows
   * it; unset means automatic.
   */
  chosen: Partial<Record<Role, string>>;
  /** The device each role uses right now. */
  using: Partial<Record<Role, PoolDevice>>;
  /** Connected devices of this place that could take each role now. */
  options: Record<Role, PoolDevice[]>;
  /**
   * The place's chosen speaker while it plays something else, such as music, and Varys speaks
   * from another one meanwhile so it isn't cut off.
   */
  playing?: PoolDevice;
}

/** A device Varys found on the network by itself that no place uses or has picked. */
export interface FoundDevice {
  id: string;
  name: string;
  model?: string;
  /** The first place it could serve. */
  place: string;
  /** The roles it could take there, a speaker first. */
  roles: Role[];
}

/** The places as `list` gives them, or as the control endpoint passes them on. */
interface ListedPlace {
  id: string;
  chosen: Partial<Record<Role, string | undefined>>;
  using: Partial<Record<Role, { id: string; name: string } | undefined>>;
  options: Record<Role, readonly { id: string; name: string; found?: boolean; model?: string }[]>;
}

/**
 * The devices Varys found on the network by itself that no place uses or has picked, each with
 * the roles it could take: the ones to offer.
 */
export function foundNotInUse(places: readonly ListedPlace[]): FoundDevice[] {
  const inUse = new Set(
    places.flatMap((place) => [
      ...Object.values(place.chosen).filter((ref) => ref !== undefined),
      ...Object.values(place.using).flatMap((device) =>
        device === undefined ? [] : [device.id, device.name],
      ),
    ]),
  );
  const found = new Map<string, FoundDevice>();
  for (const place of places) {
    for (const role of ["speaker", "camera", "microphone"] as const) {
      for (const device of place.options[role]) {
        if (device.found !== true || inUse.has(device.id) || inUse.has(device.name)) continue;
        const entry = found.get(device.id) ?? {
          id: device.id,
          name: device.name,
          model: device.model,
          place: place.id,
          roles: [],
        };
        if (!entry.roles.includes(role)) entry.roles.push(role);
        found.set(device.id, entry);
      }
    }
  }
  return [...found.values()];
}

export interface Choice {
  place: string;
  /** Undefined when the role went back to automatic. */
  device?: PoolDevice;
  /** Whether the chosen device can take the role right now. */
  ready: boolean;
}

/**
 * The pool of connected devices, split into places. Each place has one microphone, one camera
 * and one speaker, from any of its devices. Listeners follow a place id as they would a device
 * id: its audio comes from the place's microphone, its frames from its camera, and what is
 * played there goes to its speaker. A device id still reaches that device directly.
 */
export interface Places {
  ids(): string[];
  list(): PlaceState[];
  /** The device a role uses in a place right now. */
  device(place: string, role: Role): PoolDevice | undefined;
  /**
   * Picks the device for a role, or automatic when `ref` is undefined. Without a place, the
   * first place the device belongs to. Rejects a device that is unknown or not clear.
   */
  choose(role: Role, ref: string | undefined, place?: string): Promise<Choice>;
  /** The place a device or place id belongs to, if any. */
  placeOf(id: string): string | undefined;
  /**
   * Names the device by its id wherever a place named it by one of `refs`, e.g. its old name
   * after it was renamed, so the place keeps it.
   */
  keepById(deviceId: string, refs: readonly string[]): void;
  readonly frames: FrameSource;
  readonly speakers: AudioSink;
  readonly microphones: AudioSource;
  readonly speaking: SpeakingSignal;
  frameStats(id: string): FrameStats | undefined;
  /**
   * A sign that the user is at the device, now or at `at`: its speaker, or the one beside it,
   * speaks for the place once they move there. Any of the computer's own devices means the
   * computer.
   */
  userAt(deviceId: string, at?: number): void;
  /**
   * The user was heard in the place: they are at the microphone that heard them, the one that
   * heard them best where the place compares its microphones.
   */
  userHeard(place: string, at?: number): void;
  /** Where the user is, as far as Varys can tell: the device, and since when. */
  whereabouts(): { deviceId: string; since: number } | undefined;
  /** The device the user was last at, however long ago. */
  lastSeen(): string | undefined;
  /** Looks again at what is connected; call it when a device comes, goes or turns a sensor on. */
  refresh(): void;
  /** Called when a role moves to another device. */
  onChange(listener: () => void): () => void;
  close(): void;
}

export interface PlacesOptions {
  places: Record<string, PlaceSettings>;
  /** Every device Varys knows, connected or not, in a stable order. */
  devices: () => PoolDevice[];
  /** What a device sends now; undefined while it isn't connected. */
  status: (deviceId: string) => SensorStatus | undefined;
  /** Whether a device's audio call is up; a speaker without one isn't heard. */
  calling?: (deviceId: string) => boolean;
  /**
   * Whether a device is used only when the user picks it, never by Varys's own choice, e.g. a
   * speaker found on the network that config.json doesn't list.
   */
  pickedOnly?: (deviceId: string) => boolean;
  /**
   * Whether a speaker plays something for someone else now that Varys's voice would stop, e.g.
   * music cast to a Google Home. The place speaks elsewhere while it is, if it can.
   */
  busy?: (deviceId: string) => boolean;
  /** The device a role uses whenever it can, unless one is picked for it. */
  preferred?: (role: Role) => string | undefined;
  /**
   * Whether a device is a speaker in the room that no microphone's echo canceller knows of,
   * e.g. a Google Home: another device's microphone there would hand Varys's voice back.
   */
  roomSpeaker?: (deviceId: string) => boolean;
  frames: FrameSource;
  speakers: AudioSink;
  microphones: AudioSource;
  speaking: SpeakingSignal;
  frameStats: (deviceId: string) => FrameStats | undefined;
  /** Keeps a choice for the next start, e.g. in config.json. */
  save?: (place: string, role: Role, ref: string | undefined) => Promise<void>;
  log?: (line: string) => void;
  now?: () => number;
  /**
   * Whether the place may move to another microphone now: not while a conversation is on there,
   * which would hear a jump in the middle of the user's words.
   */
  steady?: (place: string) => boolean;
}

/** A Cast speaker plays a moment after Varys sends it a line, and the room echoes on after. */
const switchEchoMs = 700;
/** How much of a microphone's last moments a place hears again when it takes over: 0.6 s. */
const replaySamples = 9600;

function samplesIn(pieces: readonly Int16Array[]): number {
  return pieces.reduce((sum, piece) => sum + piece.length, 0);
}

/** The computer's own devices, which are all one spot: where the user is when at the computer. */
const computerIds = new Set([MAC_AUDIO_DEVICE_ID, COMPUTER_AUDIO_DEVICE_ID, COMPUTER_DEVICE_ID]);

/** The spot a device is at: the computer for any of its own, else the device itself. */
function spotOf(deviceId: string): string {
  return computerIds.has(deviceId) ? COMPUTER_DEVICE_ID : deviceId;
}

const computerWords = new Set(["this computer", "computer", "mac", "laptop", "desktop", "pc"]);

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** No device has the name or id asked for. */
class UnknownDeviceError extends Error {}

/**
 * The devices a name or id could mean: the exact id, else the exact name, else names that
 * contain it ("phone" finds "Sam's iPhone"). "computer" and "mac" mean this computer.
 */
export function matchDevice(
  ref: string,
  devices: readonly PoolDevice[],
  role?: Role,
): PoolDevice[] {
  const wanted = normalize(ref);
  // "The computer" hears and speaks through its own microphone and speaker when Varys uses
  // them, the Mac's or another computer's, and still sees through the console page's camera.
  const native = devices
    .filter((device) => device.id === MAC_AUDIO_DEVICE_ID || device.id === COMPUTER_AUDIO_DEVICE_ID)
    .slice(0, 1);
  if (native.length > 0 && computerWords.has(wanted) && wanted !== "this computer") {
    if (role === "microphone" || role === "speaker") return native;
    if (role === undefined) {
      return [...native, ...devices.filter((device) => device.id === COMPUTER_DEVICE_ID)];
    }
  }
  const byId = devices.filter((device) => device.id === ref);
  if (byId.length > 0) return byId;
  if (wanted === "") return [];
  const byName = devices.filter((device) => normalize(device.name) === wanted);
  if (byName.length > 0) return byName;
  if (computerWords.has(wanted)) {
    const computer = devices.filter((device) => device.id === COMPUTER_DEVICE_ID);
    if (computer.length > 0) return computer;
  }
  return devices.filter((device) => normalize(device.name).includes(wanted));
}

/** The role a spoken or typed word means: "mic", "cam", "ears", "mouth"... */
export function parseRole(word: string): Role | undefined {
  const text = normalize(word);
  if (/^(mic|mics|microphone|microphones|ears?)$/.test(text)) return "microphone";
  if (/^(cam|cams|camera|cameras|webcam|eyes?)$/.test(text)) return "camera";
  if (/^(speaker|speakers|mouth|voice)$/.test(text)) return "speaker";
  return undefined;
}

/** Words after a request that don't name the device: "speak from the TV instead". */
const trailing = /(?: (?:please|instead|now|from now on|for now|again))+$/;
/**
 * Words that point back at something said before, not at a device: "talk through it" asks the
 * agent to explain. Part of a device's name would match them otherwise ("it" in "Kitchen").
 */
const pointsBack =
  /^(?:it|it all|all of it|that|this|that one|this one|these|those|them|there|here|me|us|you|him|her|everything|something|anything)$/;

/**
 * A request such as "use the phone camera", "switch to the kitchen speaker", "use the
 * microphone on my Mac", "speak from the TV" or "listen through my phone". Undefined when the
 * words aren't one. `named` is false when only the verb says it is a speaker or microphone,
 * so the words may mean something else when no device has that name.
 */
export function parseUseRequest(
  text: string,
): { role: Role; device: string; named: boolean } | undefined {
  const words = normalize(text).replace(/^(please |varys |hey varys )+/, "");
  const speak =
    /^(?:speak|talk|answer|reply)(?: to me)? (?:from|through|on|over|via|using) (?:the |my )?(.+)$/.exec(
      words,
    );
  const listen = /^(?:listen|hear me) (?:from|through|on|via|using|with) (?:the |my )?(.+)$/.exec(
    words,
  );
  for (const [match, role] of [
    [speak, "speaker"],
    [listen, "microphone"],
  ] as const) {
    const device = match?.[1]?.replace(trailing, "").trim();
    if (device === undefined || device === "" || pointsBack.test(device)) continue;
    // "Speak through the kitchen speaker": the device's own word for its role names it.
    const said = new RegExp(` (?:${role === "speaker" ? "speakers?" : "mics?|microphones?"})$`);
    if (said.test(` ${device}`) && device.split(" ").length > 1) {
      return { role, device: device.replace(said, ""), named: true };
    }
    return { role, device, named: false };
  }
  const match =
    /^(?:use|switch to|change to|listen (?:with|on|through)|talk (?:through|on)) (?:the |my )?(.+?) (mic|microphone|cam|camera|webcam|speaker)(?: please)?$/.exec(
      words,
    ) ??
    /^(?:use|switch to|change to) (?:the |my )?(mic|microphone|cam|camera|webcam|speaker) (?:on|of|from) (?:the |my )?(.+?)(?: please)?$/.exec(
      words,
    );
  if (match === null) return undefined;
  const [first = "", second = ""] = [match[1], match[2]];
  const firstRole = parseRole(first);
  const role = firstRole ?? parseRole(second);
  const device = firstRole === undefined ? first : second;
  if (role === undefined || device === "") return undefined;
  return { role, device, named: true };
}

/**
 * Answers a spoken "use the phone camera" itself, without the agent. Undefined when the words
 * are something else.
 */
export async function useByVoice(
  places: Pick<Places, "choose">,
  text: string,
): Promise<string | undefined> {
  const request = parseUseRequest(text);
  if (request === undefined) return undefined;
  const role = request.role;
  try {
    const choice = await places.choose(request.role, request.device);
    const name = choice.device?.name ?? request.device;
    return choice.ready
      ? `Using the ${role} of ${name}.`
      : `I'll use the ${role} of ${name} once it's on.`;
  } catch (error) {
    // "Talk on the subject of…" names no device: the words are the agent's.
    if (!request.named && error instanceof UnknownDeviceError) return undefined;
    return errorMessage(error);
  }
}

/** How a pick is shown: a device's name for its id, when no other device has that name. */
function shownRef(ref: string, devices: readonly PoolDevice[]): string {
  const device = devices.find((each) => each.id === ref);
  if (device === undefined) return ref;
  const same = devices.filter((each) => normalize(each.name) === normalize(device.name));
  return same.length === 1 ? device.name : ref;
}

function belongs(settings: PlaceSettings, device: PoolDevice, all: PoolDevice[]): boolean {
  if (settings.devices === "all") return true;
  return settings.devices.some((ref) => matchDevice(ref, all).some(({ id }) => id === device.id));
}

/**
 * Which place and device a pick means, and how config.json should name the device. Without a
 * place, the first place the device belongs to; without a device, automatic in that place.
 * Throws for an unknown place, or a device that is unknown or could be several.
 */
export function findChoice(
  places: ReadonlyMap<string, PlaceSettings>,
  devices: PoolDevice[],
  ref: string | undefined,
  place?: string,
  role?: Role,
  /** Whether a device could take the role at all: a name a microphone and a speaker share. */
  takes?: (device: PoolDevice) => boolean,
): { place: string; device?: PoolDevice; stored?: string } {
  if (place !== undefined && !places.has(place)) {
    throw new Error(`There is no place called ${place}. Places: ${[...places.keys()].join(", ")}.`);
  }
  if (ref === undefined) return { place: place ?? [...places.keys()][0] ?? "home" };
  const searched = place === undefined ? [...places.keys()] : [place];
  const own = (target: string) => {
    const config = places.get(target);
    return config === undefined ? [] : devices.filter((device) => belongs(config, device, devices));
  };
  for (const target of searched) {
    let found = matchDevice(ref, own(target), role);
    if (found.length > 1 && takes !== undefined) {
      const able = found.filter(takes);
      if (able.length > 0) found = able;
    }
    const [device] = found;
    if (device === undefined) continue;
    if (found.length > 1) {
      const names = found.map((match) => match.name).join(" or ");
      throw new Error(`"${ref}" could be ${names}; say which one.`);
    }
    // A name reads better in config.json; two devices with one name for the role need the id,
    // and so does one whose name may change.
    const sameName = devices.filter(
      (other) =>
        normalize(other.name) === normalize(device.name) && (takes === undefined || takes(other)),
    );
    const byId = sameName.length > 1 || device.namedByDevice === true;
    return { place: target, device, stored: byId ? device.id : device.name };
  }
  const known = (place === undefined ? devices : own(place)).map((device) => device.name);
  throw new UnknownDeviceError(
    `No device called "${ref}".${known.length > 0 ? ` Devices: ${known.join(", ")}.` : ""}`,
  );
}

export function createPlaces(options: PlacesOptions): Places {
  const settings = new Map<string, PlaceSettings>(
    Object.entries(options.places).map(([id, place]) => [id, { ...place }]),
  );
  if (settings.size === 0) settings.set("home", { devices: "all", folders: "all" });
  const using = new Map<string, Partial<Record<Role, PoolDevice>>>();
  const listeners = new Set<() => void>();
  const micHandlers = new Map<string, Set<(audio: Pcm16Mono16k) => void>>();
  /** What each place hears from: its microphone in use, or every one it compares. */
  const micFeeds = new Map<string, Map<string, () => void>>();
  /** How each place compares its microphones, while it does. */
  const hearing = new Map<string, HearsBest>();
  /** The microphone that last heard a sound clearly best in each place. */
  const heardBest = new Map<string, string>();
  /** The last moments each compared microphone heard, to listen from when it takes over. */
  const recent = new Map<string, Pcm16Mono16k[]>();
  /** Until when each place's microphones may still hear Varys, and so aren't compared. */
  const varysUntil = new Map<string, number>();
  /** Until when a place's microphone hears silence, after a speaker in the room talked. */
  const deafUntil = new Map<string, number>();
  const log = options.log ?? (() => {});
  const now = options.now ?? Date.now;
  const whereabouts = createWhereabouts();
  /**
   * When the user last picked each place's speaker, and where they were then: being there
   * doesn't undo it, even after a break. Picked while Varys didn't know where they were, it was
   * where they are next seen.
   */
  const pickedAt = new Map<string, { at: number; spot?: string }>();
  /** Looks again once where the user is goes stale. */
  let staleTimer: NodeJS.Timeout | undefined;

  const members = (place: string): PoolDevice[] => {
    const all = options.devices();
    const config = settings.get(place);
    return config === undefined ? [] : all.filter((device) => belongs(config, device, all));
  };

  const capable = (device: PoolDevice, role: Role): boolean => {
    const status = options.status(device.id);
    if (status === undefined) return false;
    if (role === "microphone") return status.microphone;
    if (role === "camera") return status.camera;
    return status.speaker !== false;
  };

  const nameOf = (place: string): string => {
    // With one place, people think of where Varys hears them, not of a place's name.
    if (settings.size > 1) return place;
    const roleDevices = using.get(place) ?? {};
    return roleDevices.microphone?.name ?? roleDevices.speaker?.name ?? place;
  };

  /** Connected devices that can speak; those whose audio call is up, while any is. */
  const speakers = (own: PoolDevice[]): PoolDevice[] => {
    const connected = own.filter((device) => capable(device, "speaker"));
    const calling = options.calling;
    if (calling === undefined) return connected;
    const heard = connected.filter((device) => calling(device.id));
    return heard.length > 0 ? heard : connected;
  };

  /**
   * The speaker beside the user, once they moved there after the place's speaker was last
   * picked, from somewhere else; the computer's own first when they are at the computer.
   */
  const besideUser = (place: string, ready: readonly PoolDevice[]): PoolDevice | undefined => {
    const here = whereabouts.now(now());
    const picked = pickedAt.get(place);
    if (here === undefined) return undefined;
    if (picked !== undefined && (here.since <= picked.at || here.spot === picked.spot)) {
      return undefined;
    }
    const beside = ready.filter((device) => spotOf(device.id) === here.spot);
    const preferred = options.preferred?.("speaker");
    return beside.find((device) => device.id === preferred) ?? beside[0];
  };

  /**
   * The device a role should use: for the speaker the one beside the user once they moved
   * there, then the chosen one if it can, else for the speaker the device that hears the user,
   * so Varys answers where it was spoken to, else the one in use, else the first.
   */
  const pick = (place: string, role: Role, hears?: PoolDevice): PoolDevice | undefined => {
    const own = members(place);
    const able = role === "speaker" ? speakers(own) : own.filter((device) => capable(device, role));
    const busy = (device: PoolDevice) => role === "speaker" && options.busy?.(device.id) === true;
    const allReady = able.filter((device) => !busy(device));
    if (role === "speaker") {
      const beside = besideUser(place, allReady);
      if (beside !== undefined) return beside;
    }
    const chosen = settings.get(place)?.[role];
    const wanted =
      chosen === undefined
        ? undefined
        : matchDevice(chosen, own, role).find((device) => able.includes(device));
    if (wanted !== undefined && !busy(wanted)) return wanted;
    const ready = allReady.filter((device) => options.pickedOnly?.(device.id) !== true);
    // Every speaker is busy: better heard over the music than not at all.
    if (ready.length === 0 && wanted !== undefined) return wanted;
    if (role === "microphone") {
      const best = ready.find((device) => device.id === heardBest.get(place));
      if (best !== undefined) return best;
    }
    const preferred = options.preferred?.(role);
    const first = ready.find((device) => device.id === preferred);
    if (first !== undefined) return first;
    if (role === "speaker" && hears !== undefined) {
      const near = ready.find((device) => device.id === hears.id);
      if (near !== undefined) return near;
    }
    const current = using.get(place)?.[role];
    return (
      ready.find((device) => device.id === current?.id) ??
      ready[0] ??
      able.find((device) => options.pickedOnly?.(device.id) !== true)
    );
  };

  /** The place's chosen speaker, when it is busy and the place speaks elsewhere meanwhile. */
  const busyChosen = (place: string): PoolDevice | undefined => {
    const chosen = settings.get(place)?.speaker;
    if (chosen === undefined) return undefined;
    const device = matchDevice(chosen, members(place), "speaker").find(
      (each) => options.busy?.(each.id) === true,
    );
    return device === undefined || device.id === using.get(place)?.speaker?.id ? undefined : device;
  };

  /**
   * Whether the place compares its microphones to hear where the user is: none is picked, two
   * or more are on, and someone listens.
   */
  const comparing = (place: string): PoolDevice[] => {
    if (!micHandlers.has(place) || settings.get(place)?.microphone !== undefined) return [];
    const able = members(place).filter((device) => capable(device, "microphone"));
    return able.length > 1 ? able : [];
  };

  /** Whether Varys's own voice may be in the place's microphones now. */
  const hearsVarys = (place: string): boolean => {
    const speaker = using.get(place)?.speaker?.id;
    const at = now();
    if (speaker !== undefined && options.speaking.isSpeaking(speaker)) {
      varysUntil.set(place, at + ECHO_TAIL_MS + switchEchoMs);
    }
    return at < (varysUntil.get(place) ?? 0);
  };

  /** Hands what a microphone heard to the place's listeners, if it is the one in use. */
  const deliver = (place: string, deviceId: string, audio: Pcm16Mono16k) => {
    const handlers = micHandlers.get(place);
    if (handlers === undefined || using.get(place)?.microphone?.id !== deviceId) return;
    // While a speaker in the room talks, the microphone hears silence instead of Varys.
    const speaker = using.get(place)?.speaker?.id;
    if (speaker !== undefined && speaker !== deviceId && options.roomSpeaker?.(speaker) === true) {
      const at = Date.now();
      if (options.speaking.isSpeaking(speaker)) deafUntil.set(place, at + ECHO_TAIL_MS);
      if (at < (deafUntil.get(place) ?? 0)) {
        const quiet = new Int16Array(audio.length);
        for (const handler of handlers) handler(quiet);
        return;
      }
    }
    for (const handler of handlers) handler(audio);
  };

  /**
   * A piece from one of the microphones a place compares: when another hears a sound clearly
   * better than the one in use, the place listens there instead, from just before the sound
   * began, so the wake word on its way isn't cut. Never while Varys talks or a conversation is
   * on.
   */
  const compare = (place: string, deviceId: string, audio: Pcm16Mono16k) => {
    const at = now();
    const levels = hearing.get(place);
    const held = recent.get(`${place}\n${deviceId}`) ?? [];
    held.push(audio);
    while (held.length > 1 && samplesIn(held) - (held[0]?.length ?? 0) >= replaySamples) {
      held.shift();
    }
    recent.set(`${place}\n${deviceId}`, held);
    if (levels === undefined || hearsVarys(place)) return;
    levels.heard(deviceId, audio, at);
    const current = using.get(place)?.microphone?.id;
    if (current === undefined || options.steady?.(place) === false) return;
    const better = levels.better(current, at);
    if (better === undefined) return;
    const { best } = better;
    // Already the place's pick, but not one it can listen to now, e.g. one used only when picked.
    if (heardBest.get(place) === best.deviceId) return;
    heardBest.set(place, best.deviceId);
    refresh();
    if (using.get(place)?.microphone?.id !== best.deviceId) return;
    const name = (id: string) => members(place).find((device) => device.id === id)?.name ?? id;
    log(
      `${settings.size > 1 ? `${place}: ` : ""}${name(best.deviceId)} hears best ` +
        `(${Math.round(best.aboveQuietDb)} dB over its quiet, ` +
        `${name(current)} ${Math.round(better.current.aboveQuietDb)} dB)`,
    );
    // Up to the piece in hand, when it is the new microphone's: it goes on as any other.
    const handlers = [...(micHandlers.get(place) ?? [])];
    const again = recent.get(`${place}\n${best.deviceId}`) ?? [];
    for (const piece of deviceId === best.deviceId ? again.slice(0, -1) : again) {
      for (const handler of handlers) handler(piece);
    }
  };

  const feedMicrophone = (place: string) => {
    const handlers = micHandlers.get(place);
    const compared = comparing(place);
    const heard = using.get(place)?.microphone?.id;
    const wanted = new Set(
      compared.length > 0
        ? compared.map((device) => device.id)
        : handlers === undefined || heard === undefined
          ? []
          : [heard],
    );
    if (compared.length === 0) {
      hearing.delete(place);
      heardBest.delete(place);
    } else if (!hearing.has(place)) hearing.set(place, createHearsBest());
    const feeds = micFeeds.get(place) ?? new Map<string, () => void>();
    for (const [deviceId, stop] of feeds) {
      if (wanted.has(deviceId)) continue;
      stop();
      feeds.delete(deviceId);
      hearing.get(place)?.forget(deviceId);
      recent.delete(`${place}\n${deviceId}`);
      if (heardBest.get(place) === deviceId) heardBest.delete(place);
    }
    for (const deviceId of wanted) {
      if (feeds.has(deviceId)) continue;
      const stop = options.microphones.onAudio(deviceId, (audio) => {
        if (hearing.has(place)) compare(place, deviceId, audio);
        deliver(place, deviceId, audio);
      });
      feeds.set(deviceId, stop);
    }
    if (feeds.size === 0) micFeeds.delete(place);
    else micFeeds.set(place, feeds);
  };

  const refresh = () => {
    let changed = false;
    for (const place of settings.keys()) {
      const before = using.get(place) ?? {};
      const after: Partial<Record<Role, PoolDevice>> = {};
      for (const role of roles) {
        const device = pick(place, role, after.microphone);
        if (device !== undefined) after[role] = device;
      }
      using.set(place, after);
      for (const role of roles) {
        if (before[role]?.id === after[role]?.id) continue;
        changed = true;
        const where = settings.size > 1 ? `${place}: ` : "";
        const device = after[role];
        log(
          device === undefined
            ? `${where}no ${role} connected`
            : `${where}using the ${role} of ${device.name}`,
        );
      }
      feedMicrophone(place);
    }
    if (changed) for (const listener of listeners) listener();
  };

  /** A sign that the user is at the device; see `Places.userAt`. */
  const userAt = (deviceId: string, at = now()) => {
    const before = whereabouts.now(now());
    whereabouts.seen(spotOf(deviceId), at);
    const here = whereabouts.now(now());
    // A pick made while Varys didn't know where the user was was made where they are now.
    for (const picked of pickedAt.values()) picked.spot ??= here?.spot;
    if (here !== undefined && (here.since !== before?.since || here.spot !== before?.spot)) {
      if (here.spot !== before?.spot) {
        const device = options.devices().find(({ id }) => id === here.spot);
        log(`the user is at ${device?.name ?? here.spot}`);
      }
      // A place that compares its microphones listens where the user went.
      for (const place of hearing.keys()) {
        if (options.steady?.(place) === false) continue;
        const near = comparing(place).find((device) => spotOf(device.id) === here.spot);
        if (near !== undefined) heardBest.set(place, near.id);
      }
    }
    clearTimeout(staleTimer);
    if (here !== undefined) {
      // A moment after it goes stale, so it surely has.
      staleTimer = setTimeout(refresh, Math.max(0, here.last + staleMs - now()) + 10);
      staleTimer.unref?.();
    }
    refresh();
  };

  const roleDevice = (id: string, role: Role): string | undefined =>
    settings.has(id) ? using.get(id)?.[role]?.id : id;

  const missing = (id: string, role: Role) =>
    new Error(settings.size > 1 ? `No ${role} is on in ${id}.` : `No ${role} is on.`);

  const choose = async (role: Role, ref: string | undefined, place?: string): Promise<Choice> => {
    // Connected or not: a device that can take the role at all, as far as Varys knows now.
    const picked = findChoice(settings, options.devices(), ref, place, role, (device) => {
      const status = options.status(device.id);
      return status === undefined || capable(device, role);
    });
    const config = settings.get(picked.place);
    if (config !== undefined) {
      if (picked.stored === undefined) delete config[role];
      else config[role] = picked.stored;
    }
    // A speaker the user picks speaks until they move; back on automatic, it follows them at once.
    if (role === "speaker" && picked.stored !== undefined) {
      pickedAt.set(picked.place, { at: now(), spot: whereabouts.now(now())?.spot });
    } else if (role === "speaker") pickedAt.delete(picked.place);
    refresh();
    await options.save?.(picked.place, role, picked.stored);
    return picked.device === undefined
      ? { place: picked.place, ready: true }
      : { place: picked.place, device: picked.device, ready: capable(picked.device, role) };
  };

  refresh();

  return {
    ids: () => [...settings.keys()],
    list: () => {
      const all = options.devices();
      return [...settings.entries()].map(([id, config]) => {
        const own = members(id);
        const chosen: Partial<Record<Role, string>> = {};
        const able = {} as Record<Role, PoolDevice[]>;
        for (const role of roles) {
          const ref = config[role];
          if (ref !== undefined) chosen[role] = shownRef(ref, all);
          able[role] = own.filter((device) => capable(device, role));
        }
        const playing = busyChosen(id);
        return {
          id,
          name: nameOf(id),
          chosen,
          using: { ...using.get(id) },
          options: able,
          playing,
        };
      });
    },
    device: (place, role) => using.get(place)?.[role],
    choose,
    keepById(deviceId, refs) {
      const wanted = new Set(refs.map(normalize));
      const named = (ref: string) => ref !== deviceId && wanted.has(normalize(ref));
      for (const config of settings.values()) {
        for (const role of roles) {
          const ref = config[role];
          if (ref !== undefined && named(ref)) config[role] = deviceId;
        }
        if (config.devices !== "all") {
          config.devices = config.devices.map((ref) => (named(ref) ? deviceId : ref));
        }
      }
      refresh();
    },
    userAt,
    userHeard(place, at = now()) {
      const microphone = using.get(place)?.microphone;
      if (microphone === undefined) return;
      // Where the place compares its microphones it may not have moved, e.g. while Varys spoke:
      // the one hearing best tells.
      const best = hearing.get(place)?.better(microphone.id, now())?.best.deviceId;
      userAt(best ?? microphone.id, at);
    },
    whereabouts() {
      const here = whereabouts.now(now());
      return here === undefined ? undefined : { deviceId: here.spot, since: here.since };
    },
    lastSeen: () => whereabouts.last()?.spot,
    placeOf(id) {
      if (settings.has(id)) return id;
      return [...settings.keys()].find((place) =>
        members(place).some((device) => device.id === id),
      );
    },
    frames: {
      async latestFrame(id) {
        const camera = roleDevice(id, "camera");
        if (camera === undefined) throw missing(id, "camera");
        return options.frames.latestFrame(camera);
      },
      async takePhoto(id) {
        const camera = roleDevice(id, "camera");
        if (camera === undefined) throw missing(id, "camera");
        return options.frames.takePhoto?.(camera);
      },
    },
    speakers: {
      async play(id, audio, signal) {
        const speaker = roleDevice(id, "speaker");
        if (speaker === undefined) throw missing(id, "speaker");
        return options.speakers.play(speaker, audio, signal);
      },
      playsLines(id) {
        const speaker = roleDevice(id, "speaker");
        return speaker !== undefined && options.speakers.playsLines?.(speaker) === true;
      },
    },
    microphones: {
      onAudio(id, handler) {
        if (!settings.has(id)) return options.microphones.onAudio(id, handler);
        const handlers = micHandlers.get(id) ?? new Set();
        handlers.add(handler);
        micHandlers.set(id, handlers);
        feedMicrophone(id);
        return () => {
          handlers.delete(handler);
          if (handlers.size === 0) micHandlers.delete(id);
          feedMicrophone(id);
        };
      },
    },
    speaking: {
      isSpeaking(id) {
        const speaker = roleDevice(id, "speaker");
        return speaker !== undefined && options.speaking.isSpeaking(speaker);
      },
      duck(id, ducked) {
        const speaker = roleDevice(id, "speaker");
        if (speaker !== undefined) options.speaking.duck(speaker, ducked);
      },
      quieter(id, on) {
        const speaker = roleDevice(id, "speaker");
        if (speaker !== undefined) options.speaking.quieter(speaker, on);
        // The music on the place's own speaker, while Varys speaks elsewhere, goes down too.
        const playing = settings.has(id) ? busyChosen(id) : undefined;
        if (playing !== undefined) options.speaking.quieter(playing.id, on);
      },
      onSpeaking(handler) {
        return options.speaking.onSpeaking((deviceId, speaking) => {
          handler(deviceId, speaking);
          for (const [place, roleDevices] of using) {
            const speaker = roleDevices.speaker?.id;
            if (speaker !== undefined && speaker === deviceId) handler(place, speaking);
          }
        });
      },
    },
    frameStats(id) {
      const camera = roleDevice(id, "camera");
      return camera === undefined ? undefined : options.frameStats(camera);
    },
    refresh,
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      clearTimeout(staleTimer);
      for (const feeds of micFeeds.values()) for (const stop of feeds.values()) stop();
      micFeeds.clear();
      micHandlers.clear();
      listeners.clear();
    },
  };
}

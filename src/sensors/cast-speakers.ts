import { createConnection } from "node:net";
import { createLineServer } from "./cast-lines.js";
import {
  type CastAddress,
  CastFetchError,
  type CastPlayer,
  createCastSpeaker,
} from "./cast-speaker.js";
import { deviceIdFrom } from "./device-kind.js";
import { mayFollow } from "./home-address.js";
import type { SpeechPlayer } from "./hub.js";

// The Cast speakers that are devices: those config.json lists, found by their Cast id, by name
// until Varys knows the id, or at the address it gives, and with `everyFound` every other one on
// the network, each reached while it answers. A speaker is known by its Cast id, which stays when
// it is renamed in the Google Home app or the router gives it another address; its name is only
// what Varys calls it, and follows the speaker's own.

/** What to do when a speaker can't fetch Varys's lines, for the log. */
function castFetchAdvice(platform: NodeJS.Platform = process.platform): string {
  return platform === "darwin"
    ? "let node accept incoming connections: System Settings > Network > Firewall > Options"
    : "let other devices on the network reach this computer through its firewall";
}

/** One entry of `castSpeakers` in config.json. */
export interface CastSpeakerSettings {
  /** Its name in the Google Home app, e.g. "Living Room speaker"; Varys calls it the same. */
  name: string;
  /**
   * Its Cast id, which stays when it is renamed. Varys writes it in once it has found the
   * speaker by name, and from then on finds it by the id, whatever it is called.
   */
  id?: string;
  /** Its address on the network, when it can't be found by name. */
  address?: string;
}

/**
 * A Cast speaker's device id: from its Cast id once Varys knows it ("cast-0f1e2d…"), so it stays
 * when the speaker is renamed, else from its name ("Living Room speaker" is
 * "cast-living-room-speaker").
 */
export function castSpeakerDeviceId(speaker: { name: string; id?: string | undefined }): string {
  return deviceIdFrom("cast", speaker.id ?? speaker.name);
}

/**
 * What Varys learned about a speaker: its Cast id, the first time it is found in a run, or
 * another name. `before` is how it was known until now, so what named it then can name it by
 * its device id instead.
 */
export interface CastSpeakerNews {
  /** Its Cast id. */
  id: string;
  name: string;
  deviceId: string;
  /** Whether config.json lists it. */
  listed: boolean;
  /** The address config.json gives it, when it gives one: where it is now. */
  address?: string;
  before: { name: string; deviceId: string; address?: string };
}

/** Looks for the speakers again this often while any is missing. */
const SEARCH_MS = 60_000;
const CAST_PORT = 8009;

/** Whether something answers at the address, e.g. a speaker config.json gives by address. */
function answers(address: string, port: number, timeoutMs = 3000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: address, port, timeout: timeoutMs });
    const finish = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

/** A Cast speaker that is a device now. */
export interface FoundCastSpeaker {
  id: string;
  name: string;
  /** Whether config.json lists it; one only found on the network is used only when picked. */
  listed: boolean;
  /** Whether Varys knows its Cast id, so its device id stays when it is renamed. */
  namedByDevice: boolean;
  /** What it is, as it says: "TV", "Google Home Mini". */
  model?: string;
}

/** A speaker as Varys knows it now; its name and Cast id change as it learns them. */
interface Speaker {
  name: string;
  id?: string;
  address?: string;
  listed: boolean;
  model?: string;
}

/**
 * Makes each Cast speaker in config.json a device that speaks while it can be reached: found
 * on the network by its Cast id, by its name until Varys knows the id, or at the address
 * config.json gives. One that stops answering, e.g. because the computer moved to another
 * network, stops being a device, so places speak elsewhere, and is looked for again every
 * minute. With `everyFound`, every other Cast device on the network becomes a device too, so
 * the user can pick it without editing config.json. A speaker renamed in the Google Home app
 * stays the same device under its new name.
 */
export function startCastSpeakers(
  listed: readonly CastSpeakerSettings[],
  options: {
    /**
     * Makes the speaker a device, with `player` as its speaker, until `detach`. `busy` hears
     * whether another app plays there now, such as music from a phone.
     */
    attach: (id: string, player: SpeechPlayer) => { detach(): void; busy?(on: boolean): void };
    find: () => Promise<
      { name: string; address: string; port: number; id?: string; model?: string; from?: string }[]
    >;
    /** Whether a speaker answers at an address config.json gives. */
    reachable?: (address: string, port: number) => Promise<boolean>;
    /**
     * Hears a speaker's Cast id the first time it is found in a run, and its new name when it
     * was renamed, so config.json and the places can keep it by its id.
     */
    learned?: (news: CastSpeakerNews) => void;
    log: (line: string) => void;
    searchMs?: number;
    /** What to do when a speaker can't fetch Varys's lines; this computer's firewall advice by default. */
    advice?: string;
    /** Also makes every other Cast device found on the network a device. */
    everyFound?: boolean;
  },
): {
  list(): FoundCastSpeaker[];
  listed(): FoundCastSpeaker[];
  search(): void;
  close(): void;
} {
  const everyFound = options.everyFound === true;
  if (listed.length === 0 && !everyFound) {
    return { list: () => [], listed: () => [], search() {}, close() {} };
  }
  /** The speakers config.json lists, then those found on the network, as they turn up. */
  const speakers: Speaker[] = listed.map((speaker) => ({ ...speaker, listed: true }));
  const lines = createLineServer();
  const reachable = options.reachable ?? ((address, port) => answers(address, port));
  /** Where each speaker was found. */
  const found = new Map<Speaker, CastAddress>();
  const players = new Map<Speaker, CastPlayer>();
  /** The speakers that are devices now. */
  const attached = new Map<Speaker, { detach(): void; busy?(on: boolean): void }>();
  /** The speakers another app plays on now. */
  const busy = new Set<Speaker>();
  /** Speakers whose Cast id was told to `learned` in this run. */
  const told = new Set<Speaker>();
  let closed = false;
  let searching: Promise<void> | undefined;

  const where = (speaker: Speaker): CastAddress | undefined =>
    speaker.address === undefined
      ? found.get(speaker)
      : { address: speaker.address, port: CAST_PORT };

  /** Speakers already told to be let through the firewall, so it is said once. */
  const advised = new Set<Speaker>();
  /** Speakers that stopped being a device at some point. */
  const wasLost = new Set<Speaker>();
  const lose = (speaker: Speaker, error?: unknown) => {
    const device = attached.get(speaker);
    if (device === undefined) return;
    wasLost.add(speaker);
    attached.delete(speaker);
    found.delete(speaker);
    device.detach();
    if (error instanceof CastFetchError) {
      const advice = advised.has(speaker) ? "" : ` (${options.advice ?? castFetchAdvice()})`;
      advised.add(speaker);
      options.log(
        `${speaker.name} answers, but can't get Varys's voice from this computer${advice}; Varys speaks elsewhere until it can`,
      );
      return;
    }
    options.log(`${speaker.name} can't be reached; Varys speaks elsewhere until it's back`);
  };

  const attachSpeaker = (speaker: Speaker) => {
    if (closed || attached.has(speaker)) return;
    let player = players.get(speaker);
    if (player === undefined) {
      player = createCastSpeaker({
        // What it is called now, as it may be renamed while Varys runs.
        get name() {
          return speaker.name;
        },
        where: async () => where(speaker),
        lines,
        log: options.log,
      });
      players.set(speaker, player);
      player.watch((on) => {
        if (on) busy.add(speaker);
        else busy.delete(speaker);
        const device = attached.get(speaker);
        if (device === undefined) return;
        device.busy?.(on);
        options.log(
          on
            ? `${speaker.name} is playing something else; Varys speaks elsewhere so it isn't cut off`
            : `${speaker.name} is free again`,
        );
      });
    }
    const playing = player;
    attached.set(
      speaker,
      options.attach(castSpeakerDeviceId(speaker), {
        async play(audio, signal) {
          try {
            await playing.play(audio, signal);
          } catch (error) {
            lose(speaker, error);
            throw error;
          }
        },
        quieter: (on) => playing.quieter(on),
      }),
    );
    if (busy.has(speaker)) attached.get(speaker)?.busy?.(true);
    // One only found was named as it was found; it is ready again after it was lost.
    if (speaker.listed || wasLost.has(speaker)) options.log(`${speaker.name} is ready to speak`);
  };

  /**
   * The speaker a device found on the network is: by its Cast id, else at the address
   * config.json gives, else by its name.
   */
  const speakerFor = (device: {
    name: string;
    address: string;
    id?: string;
  }): Speaker | undefined => {
    const byId =
      device.id === undefined ? undefined : speakers.find((speaker) => speaker.id === device.id);
    if (byId !== undefined) return byId;
    const byAddress = speakers.find(
      (speaker) =>
        speaker.address === device.address && (speaker.id === undefined || device.id === undefined),
    );
    if (byAddress !== undefined) return byAddress;
    const name = device.name.toLowerCase();
    // A speaker Varys knows the Cast id of is that speaker, whatever another is called.
    return speakers.find(
      (speaker) =>
        speaker.address === undefined &&
        (speaker.id === undefined || device.id === undefined) &&
        speaker.name.toLowerCase() === name,
    );
  };

  /** Takes in the Cast id, name and address a speaker has on the network now. */
  const learn = (
    speaker: Speaker,
    device: { name: string; address: string; id?: string; from?: string },
  ) => {
    const before = {
      name: speaker.name,
      deviceId: castSpeakerDeviceId(speaker),
      address: speaker.address,
    };
    // A speaker that is a device keeps its device id until it is found again after it is lost.
    if (speaker.id === undefined && device.id !== undefined && !attached.has(speaker)) {
      speaker.id = device.id;
    }
    if (speaker.id !== undefined && speaker.id === device.id && speaker.name !== device.name) {
      if (speaker.name.toLowerCase() !== device.name.toLowerCase()) {
        options.log(`${speaker.name} is called ${device.name} now`);
      }
      speaker.name = device.name;
    }
    // One config.json gives by address that can't be reached there, found by its Cast id at
    // another address, has moved: the router gave it a new one. Only an answer it sent for
    // itself says so, as anyone on the network can answer for any id.
    if (
      speaker.address !== undefined &&
      speaker.id !== undefined &&
      speaker.id === device.id &&
      speaker.address !== device.address &&
      mayFollow(device.address, device.from) &&
      !attached.has(speaker)
    ) {
      options.log(
        `${speaker.name} is at ${device.address} now, not ${speaker.address}; Varys follows it there`,
      );
      speaker.address = device.address;
    }
    if (speaker.id === undefined) return;
    const renamed =
      speaker.name !== before.name ||
      castSpeakerDeviceId(speaker) !== before.deviceId ||
      speaker.address !== before.address;
    if (told.has(speaker) && !renamed) return;
    told.add(speaker);
    options.learned?.({
      id: speaker.id,
      name: speaker.name,
      deviceId: castSpeakerDeviceId(speaker),
      listed: speaker.listed,
      address: speaker.address,
      before,
    });
  };

  const look = async () => {
    const missing = speakers.filter((speaker) => !attached.has(speaker));
    // Speakers found on the network are looked for even while they are devices, as the router
    // may give one a new address, e.g. after a power cut, and it may be renamed.
    if (everyFound || speakers.some((speaker) => speaker.address === undefined)) {
      const devices = await options.find().catch(() => []);
      for (const device of devices) {
        if (closed) return;
        let speaker = speakerFor(device);
        if (speaker === undefined) {
          if (!everyFound) continue;
          speaker = { name: device.name, id: device.id, listed: false };
          speakers.push(speaker);
          missing.push(speaker);
          options.log(`found the Cast speaker ${device.name}; Varys speaks there once it's picked`);
        }
        learn(speaker, device);
        if (device.model !== undefined) speaker.model = device.model;
        if (speaker.address !== undefined) continue;
        const at = { address: device.address, port: device.port };
        if (!attached.has(speaker)) {
          found.set(speaker, at);
          attachSpeaker(speaker);
          continue;
        }
        const was = found.get(speaker);
        if (was?.address === at.address && was.port === at.port) continue;
        found.set(speaker, at);
        players.get(speaker)?.moved();
        options.log(`${speaker.name} is at a new address on the network now`);
      }
    }
    for (const speaker of missing) {
      if (speaker.address === undefined || closed) continue;
      if (await reachable(speaker.address, CAST_PORT)) attachSpeaker(speaker);
    }
  };
  const search = () => {
    searching ??= look().finally(() => {
      searching = undefined;
    });
    return searching;
  };

  void search().then(() => {
    // One renamed before Varys knew its Cast id is among those found under another name.
    const others = speakers.filter((speaker) => !speaker.listed).map((speaker) => speaker.name);
    const instead =
      others.length === 0
        ? ""
        : ` (found ${others.join(", ")}: if it was renamed, pick it with varys use speaker)`;
    for (const speaker of speakers) {
      if (speaker.listed && !attached.has(speaker)) {
        options.log(
          `can't find the Cast speaker called ${speaker.name} on the network yet; Varys keeps looking${instead}`,
        );
      }
    }
  });
  const again = setInterval(() => void search(), options.searchMs ?? SEARCH_MS);
  again.unref();
  const shown = (speaker: Speaker): FoundCastSpeaker => ({
    id: castSpeakerDeviceId(speaker),
    name: speaker.name,
    listed: speaker.listed,
    namedByDevice: speaker.id !== undefined,
    model: speaker.model,
  });
  return {
    /** Looks on the network now, e.g. once the computer wakes from sleep. */
    search: () => void search(),
    list: () => speakers.filter((speaker) => attached.has(speaker)).map(shown),
    listed: () => speakers.filter((speaker) => speaker.listed).map(shown),
    close() {
      closed = true;
      clearInterval(again);
      for (const player of players.values()) player.close();
      lines.close();
    },
  };
}

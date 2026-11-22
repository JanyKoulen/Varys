import { createConnection } from "node:net";
import { createLineServer } from "./cast-lines.js";
import {
  type CastAddress,
  CastFetchError,
  type CastPlayer,
  createCastSpeaker,
} from "./cast-speaker.js";
import { deviceIdFrom } from "./device-kind.js";
import type { SpeechPlayer } from "./hub.js";

// The Cast speakers that are devices: those config.json lists, found by name or at the address
// it gives, and with `everyFound` every other one on the network, each reached while it answers.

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
  /** Its address on the network, when it can't be found by name. */
  address?: string | undefined;
}

/** A Cast speaker's device id, from its name: "Living Room speaker" is "cast-living-room-speaker". */
export function castSpeakerDeviceId(name: string): string {
  return deviceIdFrom("cast", name);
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
}

/**
 * Makes each Cast speaker in config.json a device that speaks while it can be reached: found
 * on the network by its name, or at the address config.json gives. One that stops answering,
 * e.g. because the computer moved to another network, stops being a device, so places speak
 * elsewhere, and is looked for again every minute. With `everyFound`, every other Cast device
 * on the network becomes a device too, so the user can pick it without editing config.json.
 */
export function startCastSpeakers(
  listed: readonly CastSpeakerSettings[],
  options: {
    /**
     * Makes the speaker a device, with `player` as its speaker, until `detach`. `busy` hears
     * whether another app plays there now, such as music from a phone.
     */
    attach: (id: string, player: SpeechPlayer) => { detach(): void; busy?(on: boolean): void };
    find: () => Promise<{ name: string; address: string; port: number }[]>;
    /** Whether a speaker answers at an address config.json gives. */
    reachable?: (address: string, port: number) => Promise<boolean>;
    log: (line: string) => void;
    searchMs?: number;
    /** What to do when a speaker can't fetch Varys's lines; this computer's firewall advice by default. */
    advice?: string;
    /** Also makes every other Cast device found on the network a device. */
    everyFound?: boolean;
  },
): { list(): FoundCastSpeaker[]; close(): void } {
  const everyFound = options.everyFound === true;
  if (listed.length === 0 && !everyFound) return { list: () => [], close() {} };
  /** The speakers config.json lists, then those found on the network, as they turn up. */
  const speakers: CastSpeakerSettings[] = [...listed];
  const isListed = new Set(listed.map((speaker) => speaker.name));
  const lines = createLineServer();
  const reachable = options.reachable ?? ((address, port) => answers(address, port));
  /** Where each speaker was found, by name. */
  const found = new Map<string, CastAddress>();
  const players = new Map<string, CastPlayer>();
  /** The speakers that are devices now, by name. */
  const attached = new Map<string, { detach(): void; busy?(on: boolean): void }>();
  /** The speakers another app plays on now, by name. */
  const busy = new Set<string>();
  let closed = false;
  let searching: Promise<void> | undefined;

  const where = (speaker: CastSpeakerSettings): CastAddress | undefined =>
    speaker.address === undefined
      ? found.get(speaker.name)
      : { address: speaker.address, port: CAST_PORT };

  /** Speakers already told to be let through the firewall, so it is said once. */
  const advised = new Set<string>();
  /** Speakers that stopped being a device at some point. */
  const wasLost = new Set<string>();
  const lose = (speaker: CastSpeakerSettings, error?: unknown) => {
    const device = attached.get(speaker.name);
    if (device === undefined) return;
    wasLost.add(speaker.name);
    attached.delete(speaker.name);
    found.delete(speaker.name);
    device.detach();
    if (error instanceof CastFetchError) {
      const advice = advised.has(speaker.name) ? "" : ` (${options.advice ?? castFetchAdvice()})`;
      advised.add(speaker.name);
      options.log(
        `${speaker.name} answers, but can't get Varys's voice from this computer${advice}; Varys speaks elsewhere until it can`,
      );
      return;
    }
    options.log(`${speaker.name} can't be reached; Varys speaks elsewhere until it's back`);
  };

  const attachSpeaker = (speaker: CastSpeakerSettings) => {
    if (closed || attached.has(speaker.name)) return;
    let player = players.get(speaker.name);
    if (player === undefined) {
      player = createCastSpeaker({
        name: speaker.name,
        where: async () => where(speaker),
        lines,
        log: options.log,
      });
      players.set(speaker.name, player);
      player.watch((on) => {
        if (on) busy.add(speaker.name);
        else busy.delete(speaker.name);
        const device = attached.get(speaker.name);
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
      speaker.name,
      options.attach(castSpeakerDeviceId(speaker.name), {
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
    if (busy.has(speaker.name)) attached.get(speaker.name)?.busy?.(true);
    // One only found was named as it was found; it is ready again after it was lost.
    if (isListed.has(speaker.name) || wasLost.has(speaker.name)) {
      options.log(`${speaker.name} is ready to speak`);
    }
  };

  const look = async () => {
    const missing = speakers.filter((speaker) => !attached.has(speaker.name));
    // Speakers found by name are looked for even while they are devices, as the router may
    // give one a new address, e.g. after a power cut.
    if (everyFound || speakers.some((speaker) => speaker.address === undefined)) {
      const devices = await options.find().catch(() => []);
      for (const device of devices) {
        const known = speakers.some(
          (speaker) => speaker.name.toLowerCase() === device.name.toLowerCase(),
        );
        if (everyFound && !known && !closed) {
          const speaker = { name: device.name };
          speakers.push(speaker);
          missing.push(speaker);
          options.log(`found the Cast speaker ${device.name}; Varys speaks there once it's picked`);
        }
      }
      for (const speaker of speakers) {
        if (speaker.address !== undefined || closed) continue;
        const name = speaker.name.toLowerCase();
        const named = devices.filter((each) => each.name.toLowerCase() === name);
        const device = named[0];
        if (device === undefined) continue;
        if (!attached.has(speaker.name)) {
          found.set(speaker.name, { address: device.address, port: device.port });
          attachSpeaker(speaker);
          continue;
        }
        const was = found.get(speaker.name);
        if (named.some((each) => each.address === was?.address && each.port === was?.port)) {
          continue;
        }
        found.set(speaker.name, { address: device.address, port: device.port });
        players.get(speaker.name)?.moved();
        options.log(`${speaker.name} is at a new address on the network now`);
      }
    }
    for (const speaker of missing) {
      if (speaker.address === undefined) continue;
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
    for (const speaker of listed) {
      if (!attached.has(speaker.name)) {
        options.log(
          `can't find the Cast speaker called ${speaker.name} on the network yet; Varys keeps looking`,
        );
      }
    }
  });
  const again = setInterval(() => void search(), options.searchMs ?? SEARCH_MS);
  again.unref();
  return {
    list: () =>
      speakers
        .filter((speaker) => attached.has(speaker.name))
        .map((speaker) => ({
          id: castSpeakerDeviceId(speaker.name),
          name: speaker.name,
          listed: isListed.has(speaker.name),
        })),
    close() {
      closed = true;
      clearInterval(again);
      for (const player of players.values()) player.close();
      lines.close();
    },
  };
}

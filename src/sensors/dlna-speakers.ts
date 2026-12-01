import { defined } from "../core/defined.js";
import { createLineServer } from "./cast-lines.js";
import { deviceIdFrom } from "./device-kind.js";
import type { DlnaDevice } from "./dlna-discovery.js";
import { createDlnaSpeaker, DlnaPlayError } from "./dlna-speaker.js";
import type { SpeechPlayer } from "./hub.js";

// The DLNA media renderers on the network that are devices: each one found becomes a device with
// only a speaker, known by its UPnP id, so a new address or name doesn't make it another. Like a
// Cast speaker only found, it speaks only once the user picks it. One also reached by Cast, as
// many TVs are, is left to Cast, which says lines without taking over the screen.

/** How often the network is asked again. */
const SEARCH_MS = 2 * 60_000;
/** One missing from this many searches in a row is gone. */
const MISSED_SEARCHES = 3;

/** A renderer that is a device now. */
export interface FoundDlnaSpeaker {
  id: string;
  name: string;
  model?: string;
}

export function startDlnaSpeakers(options: {
  /** Makes the renderer a device, with `player` as its speaker, until `detach`. */
  attach: (id: string, player: SpeechPlayer) => { detach(): void };
  find: () => Promise<DlnaDevice[]>;
  /** Leaves out one reached another way, e.g. a TV that is a Cast device too. */
  skip?: (device: DlnaDevice) => boolean;
  log: (line: string) => void;
  searchMs?: number;
  /** For tests. */
  fetcher?: typeof fetch;
  localAddress?: (host: string) => Promise<string>;
}): { list(): FoundDlnaSpeaker[]; search(): void; close(): void } {
  const lines = createLineServer();
  const speakers = new Map<
    string,
    { device: DlnaDevice; missed: number; attached: { detach(): void } }
  >();
  let closed = false;
  let searching: Promise<void> | undefined;

  const look = async () => {
    const found = (await options.find().catch(() => [])).filter(
      (device) => options.skip?.(device) !== true,
    );
    if (closed) return;
    const seen = new Set<string>();
    for (const device of found) {
      seen.add(device.id);
      const known = speakers.get(device.id);
      if (known !== undefined) {
        if (known.device.name !== device.name)
          options.log(`${known.device.name} is called ${device.name} now`);
        known.device = device;
        known.missed = 0;
        continue;
      }
      const entry = { device, missed: 0, attached: { detach() {} } };
      const player = createDlnaSpeaker({
        control: () => entry.device.control,
        lines,
        ...defined({ fetcher: options.fetcher, localAddress: options.localAddress }),
      });
      entry.attached = options.attach(deviceIdFrom("dlna", device.id), {
        async play(audio, signal) {
          try {
            await player.play(audio, signal);
          } catch (error) {
            if (error instanceof DlnaPlayError) {
              options.log(`${entry.device.name} ${error.message}; Varys speaks elsewhere`);
            }
            throw error;
          }
        },
      });
      speakers.set(device.id, entry);
      options.log(`found the speaker ${device.name}; Varys speaks there once it's picked`);
    }
    for (const [id, entry] of speakers) {
      if (seen.has(id)) continue;
      entry.missed += 1;
      if (entry.missed < MISSED_SEARCHES) continue;
      entry.attached.detach();
      speakers.delete(id);
      options.log(`${entry.device.name} isn't on the network any more`);
    }
  };
  const search = () => {
    searching ??= look().finally(() => {
      searching = undefined;
    });
    return searching;
  };
  void search();
  const again = setInterval(() => void search(), options.searchMs ?? SEARCH_MS);
  again.unref();

  return {
    /** Looks on the network now, e.g. once the computer wakes from sleep. */
    search: () => void search(),
    list: () =>
      [...speakers.values()].map(({ device }) => ({
        id: deviceIdFrom("dlna", device.id),
        name: device.name,
        ...defined({ model: device.model }),
      })),
    close() {
      closed = true;
      clearInterval(again);
      for (const entry of speakers.values()) entry.attached.detach();
      speakers.clear();
      lines.close();
    },
  };
}

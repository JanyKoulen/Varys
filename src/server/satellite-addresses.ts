import { mayFollow } from "../sensors/home-address.js";
import type { FoundSatellite } from "../sensors/wyoming-discovery.js";
import { parseAddress } from "../sensors/wyoming-satellite.js";

// A voice satellite keeps the name it announces on the network when the router gives it another
// address. Varys learns that name for each satellite config.json adds once it finds the
// satellite at the address config.json gives, and from then on follows it to its new address
// when it stops answering at the old one. Home Assistant's Wyoming integration finds satellites
// the same way, and keeps each by that name.

/** A satellite config.json adds. */
export interface AddedSatellite {
  name: string;
  address: string;
  id?: string;
}

/** What Varys learned about a satellite config.json adds, to keep in config.json. */
export interface SatelliteNews {
  name: string;
  /** The name it announces, newly learned. */
  id?: string;
  /** Its new address, with the port when it isn't Wyoming's own. */
  address?: string;
  /** Its address before and now, for the log. */
  moved?: { from: string; to: string };
}

const WYOMING_PORT = 10_700;

/** An address as config.json writes it: `192.168.1.41`, or `192.168.1.41:10800`. */
function written(found: FoundSatellite): string {
  const host = found.address.includes(":") ? `[${found.address}]` : found.address;
  return found.port === WYOMING_PORT ? host : `${host}:${found.port}`;
}

/**
 * What to keep about each satellite config.json adds by address, given those found now: the
 * name of one found where config.json says, and the new address of one found elsewhere while
 * it isn't working. One given by a name such as kitchen-pi.local is found by that name already.
 */
export function satelliteNews(
  found: readonly FoundSatellite[],
  satellites: readonly AddedSatellite[],
  working: (name: string) => boolean,
): SatelliteNews[] {
  const news: SatelliteNews[] = [];
  // Only answers a satellite sent for itself: anyone on the network can answer for any name.
  const firsthand = found.filter((each) => mayFollow(each.address, each.from));
  const at = (satellite: AddedSatellite) => parseAddress(satellite.address);
  for (const satellite of satellites) {
    const where = at(satellite);
    if (where === undefined || !/^[\d.]+$|:/.test(where.host)) continue;
    if (satellite.id === undefined) {
      const here = firsthand.filter(
        (each) => each.address === where.host && each.port === where.port,
      );
      const id = here[0]?.id;
      if (here.length !== 1 || id === undefined) continue;
      if (satellites.some((other) => other.id === id)) continue;
      news.push({ name: satellite.name, id });
      continue;
    }
    if (working(satellite.name)) continue;
    const there = firsthand.find((each) => each.id === satellite.id);
    if (there === undefined || (there.address === where.host && there.port === where.port)) {
      continue;
    }
    // Not onto another satellite's address.
    if (satellites.some((other) => other !== satellite && at(other)?.host === there.address)) {
      continue;
    }
    const address = written(there);
    news.push({
      name: satellite.name,
      address,
      moved: { from: satellite.address, to: address },
    });
  }
  return news;
}

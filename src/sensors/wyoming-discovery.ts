import { findMdnsServices, type MdnsService } from "./mdns.js";

// Finds the voice satellites on the home network that announce themselves over multicast DNS
// as `_wyoming._tcp`, as wyoming-satellite does and Home Assistant finds them. Each announces an
// instance name that stays when its address changes: wyoming-satellite's is its network card's
// MAC address unless it was given another.

const SERVICE = "_wyoming._tcp.local";

/** A Wyoming service on the network. */
export interface FoundSatellite {
  /** Its instance name, which stays when its address changes. Lowercase. */
  id: string;
  address: string;
  port: number;
  /** The address its answer came from. */
  from?: string;
}

/** A satellite, from what it answered. */
export function satelliteFrom(service: MdnsService): FoundSatellite | undefined {
  const id = service.instance.slice(0, -(SERVICE.length + 1)).toLowerCase();
  if (id === "" || id.length > 100) return undefined;
  return { id, address: service.address, port: service.port, from: service.from };
}

/** Asks the network for Wyoming services. Never throws. */
export async function findWyomingSatellites({ waitMs = 2000 } = {}): Promise<FoundSatellite[]> {
  return (await findMdnsServices(SERVICE, { waitMs })).flatMap((service) => {
    const found = satelliteFrom(service);
    return found === undefined ? [] : [found];
  });
}

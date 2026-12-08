import { findMdnsServices, type MdnsService, mdnsQuery, parseMdnsAnswer } from "./mdns.js";
import { cleanDeviceName, namedApart } from "./protocol.js";

// Finds Cast speakers and screens on the home network (Google Home, Nest, Chromecast and
// speakers with Chromecast built in) the way phones do: one multicast DNS question for
// `_googlecast._tcp.local`, answered by each with its name and address. The question asks for
// answers sent straight back, so nothing needs to join the multicast group.

/** A Cast device on the network. */
export interface CastDevice {
  /** The name it has in the Google Home app, e.g. "Living Room speaker". */
  name: string;
  address: string;
  port: number;
  /**
   * Its Cast id, which stays the same when it is renamed in the Google Home app or moves to
   * another address, else its instance name. Lowercase, without dashes.
   */
  id?: string;
  /**
   * What it is, to name it by when it is new: "TV" for one with a screen, else its model as it
   * says, e.g. "Google Home Mini". Left out when it doesn't say.
   */
  model?: string;
  /** The address its answer came from. */
  from?: string;
}

/** The Cast capability bit of a device that shows video, a TV or a Chromecast on one. */
const VIDEO_OUT = 1;

/** What a Cast device is, from its TXT record: "TV" for a screen, else its model. */
function castModel(txt: Map<string, string> | undefined): string | undefined {
  const capabilities = Number(txt?.get("ca"));
  if (Number.isInteger(capabilities) && (capabilities & VIDEO_OUT) !== 0) return "TV";
  const model = txt?.get("md");
  return model === undefined ? undefined : cleanDeviceName(model);
}

const SERVICE = "_googlecast._tcp.local";

/** The question, as a DNS packet. */
export function castQuery(): Buffer {
  return mdnsQuery(SERVICE);
}

/** A Cast device, from what it answered. */
function castDevice(service: MdnsService): CastDevice | undefined {
  // Any device on the network can answer, with any name: it is shown and said, so cleaned.
  const name = cleanDeviceName(
    service.txt.get("fn") ?? service.instance.split(".")[0] ?? service.instance,
  );
  if (name === undefined) return undefined;
  return {
    name,
    address: service.address,
    port: service.port,
    id: (service.txt.get("id") ?? service.instance).toLowerCase().replaceAll("-", ""),
    model: castModel(service.txt),
    from: service.from,
  };
}

/** The Cast devices one answer names; anything it can't read is left out. */
export function parseCastAnswer(packet: Buffer): CastDevice[] {
  return parseMdnsAnswer(packet, SERVICE).flatMap((service) => {
    const device = castDevice(service);
    return device === undefined ? [] : [device];
  });
}

/**
 * Asks the network for Cast devices and collects the answers for `waitMs`. Never throws. Some
 * devices (a TV with Chromecast built in, often) answer only to the multicast group, which
 * `findMdnsServices` listens to.
 */
export async function findCastDevices({ waitMs = 2000 } = {}): Promise<CastDevice[]> {
  const found = new Map<string, CastDevice>();
  for (const service of await findMdnsServices(SERVICE, { waitMs })) {
    const device = castDevice(service);
    if (device !== undefined) found.set(device.id ?? device.name, device);
  }
  return namedApart([...found.values()]);
}

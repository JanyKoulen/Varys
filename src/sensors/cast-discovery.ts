import { createSocket } from "node:dgram";
import { defined } from "../core/defined.js";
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
const MDNS_ADDRESS = "224.0.0.251";
const MDNS_PORT = 5353;
const TYPE_A = 1;
const TYPE_PTR = 12;
const TYPE_TXT = 16;
const TYPE_SRV = 33;

/** The question, as a DNS packet. */
export function castQuery(): Buffer {
  const name = SERVICE.split(".").flatMap((label) => [label.length, ...Buffer.from(label)]);
  return Buffer.from([
    // id, flags, one question, no answers
    0,
    0,
    0,
    0,
    0,
    1,
    0,
    0,
    0,
    0,
    0,
    0,
    ...name,
    0,
    0,
    TYPE_PTR,
    0,
    1,
  ]);
}

/** Reads a name at `at`, following compression pointers. */
function readName(packet: Buffer, start: number): { name: string; end: number } | undefined {
  const labels: string[] = [];
  let at = start;
  let end: number | undefined;
  for (let jumps = 0; jumps < 32; jumps += 1) {
    const length = packet[at];
    if (length === undefined) return undefined;
    if (length === 0) return { name: labels.join("."), end: end ?? at + 1 };
    if ((length & 0xc0) === 0xc0) {
      const low = packet[at + 1];
      if (low === undefined) return undefined;
      end ??= at + 2;
      at = ((length & 0x3f) << 8) | low;
      continue;
    }
    if (at + 1 + length > packet.length) return undefined;
    labels.push(packet.toString("utf8", at + 1, at + 1 + length));
    at += 1 + length;
  }
  return undefined;
}

/** The `key=value` strings of a TXT record. */
function readTxt(data: Buffer): Map<string, string> {
  const values = new Map<string, string>();
  let at = 0;
  while (at < data.length) {
    const length = data[at] ?? 0;
    const entry = data.toString("utf8", at + 1, at + 1 + length);
    const equals = entry.indexOf("=");
    if (equals > 0) values.set(entry.slice(0, equals).toLowerCase(), entry.slice(equals + 1));
    at += 1 + length;
  }
  return values;
}

/** The Cast devices one answer names; anything it can't read is left out. */
export function parseCastAnswer(packet: Buffer): CastDevice[] {
  if (packet.length < 12) return [];
  const count = (offset: number) => packet.readUInt16BE(offset);
  const questions = count(4);
  const records = count(6) + count(8) + count(10);
  let at = 12;
  for (let index = 0; index < questions; index += 1) {
    const name = readName(packet, at);
    if (name === undefined) return [];
    at = name.end + 4;
  }
  const instances = new Set<string>();
  const services = new Map<string, { port: number; host: string }>();
  const texts = new Map<string, Map<string, string>>();
  const hosts = new Map<string, string>();
  for (let index = 0; index < records; index += 1) {
    const name = readName(packet, at);
    if (name === undefined || name.end + 10 > packet.length) break;
    const type = packet.readUInt16BE(name.end);
    const length = packet.readUInt16BE(name.end + 8);
    const data = name.end + 10;
    if (data + length > packet.length) break;
    const owner = name.name.toLowerCase();
    if (type === TYPE_PTR && owner === SERVICE) {
      const instance = readName(packet, data);
      if (instance !== undefined) instances.add(instance.name.toLowerCase());
    } else if (type === TYPE_SRV && length >= 7) {
      const target = readName(packet, data + 6);
      if (target !== undefined) {
        services.set(owner, {
          port: packet.readUInt16BE(data + 4),
          host: target.name.toLowerCase(),
        });
      }
    } else if (type === TYPE_TXT) {
      texts.set(owner, readTxt(packet.subarray(data, data + length)));
    } else if (type === TYPE_A && length === 4) {
      hosts.set(owner, [...packet.subarray(data, data + 4)].join("."));
    }
    at = data + length;
  }
  const devices: CastDevice[] = [];
  // A device may answer with its records and not the pointer to them.
  for (const instance of new Set([...instances, ...services.keys()])) {
    const service = services.get(instance);
    const address = service === undefined ? undefined : hosts.get(service.host);
    if (service === undefined || address === undefined) continue;
    // Any device on the network can answer, with any name: it is shown and said, so cleaned.
    const name = cleanDeviceName(
      texts.get(instance)?.get("fn") ?? instance.split(".")[0] ?? instance,
    );
    if (name === undefined) continue;
    devices.push({
      name,
      address,
      port: service.port,
      id: (texts.get(instance)?.get("id") ?? instance).toLowerCase().replaceAll("-", ""),
      ...defined({ model: castModel(texts.get(instance)) }),
    });
  }
  return devices;
}

/** How long after the first question the second is asked, in case one got lost. */
const AGAIN_MS = 500;

/**
 * Asks the network for Cast devices and collects the answers for `waitMs`. Never throws.
 *
 * It listens on the multicast DNS port with the group joined, as the computer's own resolver
 * does, because some devices (a TV with Chromecast built in, often) answer only to the group
 * and never straight back. Where that port can't be shared, it asks from a port of its own and
 * hears only the answers sent straight back.
 */
export async function findCastDevices({ waitMs = 2000 } = {}): Promise<CastDevice[]> {
  return namedApart((await ask(MDNS_PORT, waitMs)) ?? (await ask(0, waitMs)) ?? []);
}

/** The devices found asking from `port`; undefined when that port can't be used. */
function ask(port: number, waitMs: number): Promise<CastDevice[] | undefined> {
  return new Promise((resolve) => {
    const found = new Map<string, CastDevice>();
    const socket = createSocket({ type: "udp4", reuseAddr: true });
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    let again: NodeJS.Timeout | undefined;
    const finish = (devices: CastDevice[] | undefined) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(again);
      socket.close();
      resolve(devices);
    };
    socket.on("error", () => finish(found.size > 0 ? [...found.values()] : undefined));
    socket.on("message", (packet) => {
      for (const device of parseCastAnswer(packet)) found.set(device.id ?? device.name, device);
    });
    socket.bind(port, () => {
      if (port === MDNS_PORT) {
        try {
          socket.addMembership(MDNS_ADDRESS);
        } catch {
          finish(undefined);
          return;
        }
      }
      const query = castQuery();
      const send = () =>
        socket.send(query, MDNS_PORT, MDNS_ADDRESS, (error) => {
          if (error !== null) finish(found.size > 0 ? [...found.values()] : undefined);
        });
      send();
      again = setTimeout(send, AGAIN_MS);
      timer = setTimeout(() => finish([...found.values()]), waitMs);
    });
  });
}

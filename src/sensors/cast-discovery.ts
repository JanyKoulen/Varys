import { createSocket } from "node:dgram";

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
    const name = texts.get(instance)?.get("fn") ?? instance.split(".")[0] ?? instance;
    devices.push({ name, address, port: service.port });
  }
  return devices;
}

/** Asks the network for Cast devices and collects the answers for `waitMs`. Never throws. */
export function findCastDevices({ waitMs = 2000 } = {}): Promise<CastDevice[]> {
  return new Promise((resolve) => {
    const found = new Map<string, CastDevice>();
    const socket = createSocket({ type: "udp4", reuseAddr: true });
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.close();
      resolve([...found.values()]);
    };
    const timer = setTimeout(finish, waitMs);
    socket.on("error", finish);
    socket.on("message", (packet) => {
      for (const device of parseCastAnswer(packet)) found.set(device.name, device);
    });
    socket.bind(0, () => {
      const query = castQuery();
      socket.send(query, MDNS_PORT, MDNS_ADDRESS, (error) => {
        if (error !== null) finish();
      });
    });
  });
}

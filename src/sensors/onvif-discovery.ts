import { randomUUID } from "node:crypto";
import { createSocket } from "node:dgram";
import { defined } from "../core/defined.js";
import { cleanDeviceName, namedApart } from "./protocol.js";

// Finds the cameras on the home network that speak ONVIF, as most network cameras do (Reolink,
// Hikvision, Dahua, Amcrest, Tapo and others): one WS-Discovery probe sent to the multicast
// group, answered by each camera with its id, name, model and where it takes ONVIF requests.
// Home Assistant's ONVIF integration and camera apps find cameras the same way. Finding one
// needs no password; using it does, which the user gives when they add it.

/** A camera found on the network. */
export interface FoundCamera {
  /** Its WS-Discovery id, which stays when its address changes. Lowercase, without dashes. */
  id: string;
  /** The name it gives itself, else its model, else "Camera". */
  name: string;
  /** Its model, when it says, e.g. "E1 Pro". */
  model?: string;
  /** Its address on the network, e.g. 192.168.1.40. */
  address: string;
  /** Where it takes ONVIF requests, e.g. http://192.168.1.40:8000/onvif/device_service. */
  service: string;
}

const GROUP = "239.255.255.250";
const PORT = 3702;
/** An answer larger than this is no camera's: it is left unread. */
const MAX_ANSWER_BYTES = 64 * 1024;

/** The probe, as WS-Discovery sends it, for devices that send video. */
export function onvifProbe(messageId: string = randomUUID()): Buffer {
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>` +
      `<e:Envelope xmlns:e="http://www.w3.org/2003/05/soap-envelope" xmlns:w="http://schemas.xmlsoap.org/ws/2004/08/addressing" xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery" xmlns:dn="http://www.onvif.org/ver10/network/wsdl">` +
      `<e:Header><w:MessageID>uuid:${messageId}</w:MessageID>` +
      `<w:To e:mustUnderstand="true">urn:schemas-xmlsoap-org:ws:2005:04:discovery</w:To>` +
      `<w:Action e:mustUnderstand="true">http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</w:Action></e:Header>` +
      `<e:Body><d:Probe><d:Types>dn:NetworkVideoTransmitter</d:Types></d:Probe></e:Body></e:Envelope>`,
  );
}

/** The text of the first element with this local name, whatever its namespace prefix. */
function element(xml: string, name: string): string | undefined {
  const match = new RegExp(
    `<(?:[\\w-]+:)?${name}(?:\\s[^>]*)?>([^<]*)</(?:[\\w-]+:)?${name}>`,
  ).exec(xml);
  return match?.[1]?.trim();
}

/** The value of an ONVIF scope such as onvif://www.onvif.org/name/Front%20door. */
function scope(scopes: string[], kind: string): string | undefined {
  const prefix = `onvif://www.onvif.org/${kind}/`;
  const value = scopes.find((each) => each.toLowerCase().startsWith(prefix))?.slice(prefix.length);
  if (value === undefined || value === "") return undefined;
  try {
    return cleanDeviceName(decodeURIComponent(value).replaceAll("_", " "));
  } catch {
    return cleanDeviceName(value);
  }
}

/** The cameras one answer names; anything it can't read is left out. */
export function parseOnvifAnswer(packet: Buffer): FoundCamera[] {
  if (packet.length > MAX_ANSWER_BYTES) return [];
  const xml = packet.toString("utf8");
  const matches = xml.split(/<(?:[\w-]+:)?ProbeMatch(?=[\s>])/).slice(1);
  return matches.flatMap((match) => {
    const id = element(match, "Address")
      ?.replace(/^urn:uuid:/i, "")
      .toLowerCase()
      .replaceAll("-", "");
    const services = (element(match, "XAddrs") ?? "").split(/\s+/);
    // The first plain IPv4 address, the one other devices on the home network reach.
    const service = services.find((each) => /^https?:\/\/\d{1,3}(\.\d{1,3}){3}[:/]/i.test(each));
    if (id === undefined || id === "" || !/^[\w.:]+$/.test(id) || service === undefined) return [];
    let address: string;
    try {
      address = new URL(service).hostname;
    } catch {
      return [];
    }
    const scopes = (element(match, "Scopes") ?? "").split(/\s+/);
    const model = scope(scopes, "hardware");
    const name = scope(scopes, "name") ?? model ?? "Camera";
    return [{ id, name, address, service, ...defined({ model }) }];
  });
}

/** How long after the first probe the second is sent, in case one got lost. */
const AGAIN_MS = 500;

/** Asks the network for ONVIF cameras and collects the answers for `waitMs`. Never throws. */
export function findOnvifCameras({ waitMs = 2500 } = {}): Promise<FoundCamera[]> {
  return new Promise((resolve) => {
    const found = new Map<string, FoundCamera>();
    const socket = createSocket({ type: "udp4", reuseAddr: true });
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    let again: NodeJS.Timeout | undefined;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(again);
      socket.close();
      resolve(namedApart([...found.values()]));
    };
    socket.on("error", finish);
    socket.on("message", (packet) => {
      for (const camera of parseOnvifAnswer(packet)) found.set(camera.id, camera);
    });
    socket.bind(0, () => {
      const probe = onvifProbe();
      const send = () =>
        socket.send(probe, PORT, GROUP, (error) => {
          if (error !== null) finish();
        });
      send();
      again = setTimeout(send, AGAIN_MS);
      timer = setTimeout(finish, waitMs);
    });
  });
}

import { multicast } from "./multicast.js";
import { cleanDeviceName, namedApart } from "./protocol.js";

// Finds the speakers and TVs on the home network that play what they are sent over UPnP (DLNA
// media renderers): many TVs, soundbars, Sonos and other networked speakers. One SSDP search
// is answered by each with where its description is; the description gives its name, model,
// id and where it takes play requests. Home Assistant's DLNA integration finds them the same way.

/** A media renderer found on the network. */
export interface DlnaDevice {
  /** Its UPnP id (UDN), which stays when its address changes. Lowercase, without dashes. */
  id: string;
  /** The name it gives itself, e.g. "Living room". */
  name: string;
  /** What it is: "TV" for a screen, else its model, when it says. */
  model?: string;
  /** Its address on the network, e.g. 192.168.1.30. */
  address: string;
  /** Where it takes play requests (its AVTransport control address). */
  control: string;
}

const GROUP = "239.255.255.250";
const PORT = 1900;
const RENDERER = "urn:schemas-upnp-org:device:MediaRenderer:1";
const AV_TRANSPORT = "urn:schemas-upnp-org:service:AVTransport:1";
/** A description larger than this is no speaker's: it is left unread. */
const MAX_DESCRIPTION_BYTES = 256 * 1024;
const DESCRIPTION_MS = 3000;

/** The search, as SSDP sends it, for media renderers. */
export function ssdpSearch(): Buffer {
  return Buffer.from(
    [
      "M-SEARCH * HTTP/1.1",
      `HOST: ${GROUP}:${PORT}`,
      'MAN: "ssdp:discover"',
      "MX: 2",
      `ST: ${RENDERER}`,
      "",
      "",
    ].join("\r\n"),
  );
}

/** Where an answer to the search says the device's description is; only http on its own address. */
export function descriptionAt(packet: Buffer, from: string): string | undefined {
  const text = packet.toString("utf8", 0, Math.min(packet.length, 4096));
  if (!/^HTTP\/1\.1 200/i.test(text) && !/^NOTIFY /i.test(text)) return undefined;
  const location = /^location:\s*(\S+)\s*$/im.exec(text)?.[1];
  if (location === undefined) return undefined;
  try {
    const url = new URL(location);
    // A device names only itself: a description elsewhere would have Varys fetch from anywhere.
    return url.protocol === "http:" && url.hostname === from ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function decode(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** The text of the first element with this local name, whatever its namespace prefix. */
function element(xml: string, name: string): string | undefined {
  const match = new RegExp(
    `<(?:[\\w-]+:)?${name}(?:\\s[^>]*)?>([^<]*)</(?:[\\w-]+:)?${name}>`,
  ).exec(xml);
  const value = match?.[1]?.trim();
  return value === undefined || value === "" ? undefined : decode(value);
}

/** What a description says the device is: "TV" for a screen, else its model. */
function modelOf(xml: string): string | undefined {
  const about = [element(xml, "X_deviceCategory"), element(xml, "modelDescription")].join(" ");
  if (/\bTV\b|Display\./.test(about)) return "TV";
  const model = element(xml, "modelName");
  return model === undefined ? undefined : cleanDeviceName(model);
}

/** A renderer from its description, fetched from `at`; undefined when it can't play. */
export function parseDescription(xml: string, at: string): DlnaDevice | undefined {
  if (!xml.includes(RENDERER)) return undefined;
  const id = element(xml, "UDN")
    ?.replace(/^uuid:/i, "")
    .toLowerCase()
    .replaceAll("-", "");
  const name = cleanDeviceName(element(xml, "friendlyName") ?? "");
  const service = xml
    .split(/<(?:[\w-]+:)?service(?=[\s>])/)
    .find((part) => element(part, "serviceType") === AV_TRANSPORT);
  const controlPath = service === undefined ? undefined : element(service, "controlURL");
  if (
    id === undefined ||
    !/^[\w.:]+$/.test(id) ||
    name === undefined ||
    controlPath === undefined
  ) {
    return undefined;
  }
  let control: URL;
  let base: URL;
  try {
    base = new URL(element(xml, "URLBase") ?? at);
    control = new URL(controlPath, base);
  } catch {
    return undefined;
  }
  // Play requests go to the device itself, never somewhere its description points.
  const from = new URL(at).hostname;
  if (control.hostname !== from || control.protocol !== "http:") return undefined;
  return { id, name, address: from, control: control.href, model: modelOf(xml) };
}

/**
 * The body's text, given up on as it arrives once it runs past {@link MAX_DESCRIPTION_BYTES}:
 * whatever answers at the address can send anything, with or without a length.
 */
async function readCapped(response: Response): Promise<string | undefined> {
  const reader = response.body?.getReader();
  if (reader === undefined) return "";
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString("utf8");
    length += value.length;
    if (length > MAX_DESCRIPTION_BYTES) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
}

/**
 * Reads the description at `url`. A redirect is not followed: the description is read only
 * from the device that answered the search.
 */
export async function readDescription(
  url: string,
  fetcher: typeof fetch = fetch,
): Promise<DlnaDevice | undefined> {
  try {
    const response = await fetcher(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(DESCRIPTION_MS),
    });
    const length = Number(response.headers.get("content-length") ?? 0);
    if (!response.ok || length > MAX_DESCRIPTION_BYTES) {
      await response.body?.cancel();
      return undefined;
    }
    const xml = await readCapped(response);
    return xml === undefined ? undefined : parseDescription(xml, url);
  } catch {
    return undefined;
  }
}

/**
 * Asks the network for media renderers, collects the answers for `waitMs` and reads each one's
 * description. Never throws.
 */
export async function findDlnaDevices({
  waitMs = 2500,
  fetcher = fetch,
}: {
  waitMs?: number;
  fetcher?: typeof fetch;
} = {}): Promise<DlnaDevice[]> {
  const locations = new Set<string>();
  await multicast({
    message: ssdpSearch(),
    group: GROUP,
    port: PORT,
    waitMs,
    heard: (packet, from) => {
      const location = descriptionAt(packet, from);
      // A few at most: a network that answers with hundreds isn't a home's.
      if (location !== undefined && locations.size < 32) locations.add(location);
    },
  });
  const devices = await Promise.all([...locations].map((url) => readDescription(url, fetcher)));
  const byId = new Map<string, DlnaDevice>();
  for (const device of devices) if (device !== undefined) byId.set(device.id, device);
  return namedApart([...byId.values()]);
}

import { createSocket } from "node:dgram";
import type { AudioStream } from "../core/providers.js";
import { type LineServer, playLength, wavOf } from "./cast-lines.js";
import { hostOf } from "./cast-speaker.js";
import type { SpeechPlayer } from "./hub.js";

// Says Varys's lines on a DLNA media renderer (a TV, soundbar or networked speaker that plays
// what it is sent over UPnP): each line is a WAV file served once at an address nobody can
// guess, as for a Cast speaker, and the renderer is told to play it (AVTransport's
// SetAVTransportURI, then Play). Which renderers are devices is server/start.ts's.

const AV_TRANSPORT = "urn:schemas-upnp-org:service:AVTransport:1";
/** How long the renderer gets to answer each request. */
const REQUEST_MS = 5000;
/** After a line's length, a little more for the renderer to start and finish it. */
const PLAY_TAIL_MS = 1200;

/** The renderer said no to a request, or couldn't be reached. */
export class DlnaPlayError extends Error {}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** A request to the renderer's AVTransport service, as UPnP sends it. */
export function soapBody(action: string, args: Record<string, string | number>): string {
  const inner = Object.entries(args)
    .map(([key, value]) => `<${key}>${escapeXml(String(value))}</${key}>`)
    .join("");
  return (
    `<?xml version="1.0" encoding="utf-8"?>` +
    `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">` +
    `<s:Body><u:${action} xmlns:u="${AV_TRANSPORT}">${inner}</u:${action}></s:Body></s:Envelope>`
  );
}

/** What the renderer is told the line is: a WAV file, titled so its screen says Varys. */
export function lineMetadata(url: string): string {
  return (
    `<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">` +
    `<item id="varys" parentID="0" restricted="1"><dc:title>Varys</dc:title>` +
    `<upnp:class>object.item.audioItem</upnp:class>` +
    `<res protocolInfo="http-get:*:audio/wav:*">${escapeXml(url)}</res></item></DIDL-Lite>`
  );
}

/** The address this computer has on the network that reaches `host`. */
async function localAddressFor(host: string): Promise<string> {
  const socket = createSocket("udp4");
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      // Nothing is sent: connecting only picks the way out, and with it this computer's address.
      socket.connect(9, host, () => resolve());
    });
    return socket.address().address;
  } finally {
    socket.close();
  }
}

export interface DlnaSpeakerOptions {
  /** Where it takes play requests now; it may move to another address. */
  control: () => string;
  lines: LineServer;
  fetcher?: typeof fetch;
  /** This computer's address on the renderer's network; tests give their own. */
  localAddress?: (host: string) => Promise<string>;
}

export function createDlnaSpeaker(options: DlnaSpeakerOptions): SpeechPlayer {
  const fetcher = options.fetcher ?? fetch;
  const send = async (action: string, args: Record<string, string | number>) => {
    let response: Response;
    try {
      response = await fetcher(options.control(), {
        method: "POST",
        headers: {
          "Content-Type": 'text/xml; charset="utf-8"',
          SOAPACTION: `"${AV_TRANSPORT}#${action}"`,
        },
        body: soapBody(action, args),
        // Play requests go to the device itself, never where a redirect points.
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_MS),
      });
    } catch (error) {
      throw new DlnaPlayError(
        `can't be reached (${error instanceof Error ? error.message : error})`,
      );
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new DlnaPlayError(`said no to ${action} (HTTP ${response.status})`);
    }
    await response.body?.cancel();
  };

  return {
    async play(audio: AudioStream, signal?: AbortSignal) {
      const wav = await wavOf(audio, signal);
      if (wav === undefined || signal?.aborted === true) return;
      const path = options.lines.offer(wav);
      try {
        const host = new URL(options.control()).hostname;
        const local = await (options.localAddress ?? localAddressFor)(host);
        const url = `http://${hostOf(local)}:${await options.lines.port()}${path}`;
        await send("SetAVTransportURI", {
          InstanceID: 0,
          CurrentURI: url,
          CurrentURIMetaData: lineMetadata(url),
        });
        await send("Play", { InstanceID: 0, Speed: 1 });
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, playLength(wav) + PLAY_TAIL_MS);
          signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
        // Stopped part way, or done: the renderer goes back to what it showed.
        await send("Stop", { InstanceID: 0 }).catch(() => {});
      } finally {
        options.lines.drop(path);
      }
    },
  };
}

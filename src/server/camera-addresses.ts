import { mayFollow } from "../sensors/home-address.js";
import type { FoundCamera } from "../sensors/onvif-discovery.js";

// A camera on the network keeps its ONVIF id when the router gives it another address, e.g.
// after a power cut or a new router. Varys learns the id of each camera config.json adds once it
// finds the camera at the address config.json gives, and from then on follows the camera to its
// new address when it stops answering at the old one, instead of losing it until someone edits
// config.json. Home Assistant does the same: an entry is known by its device's unique id, and a
// discovery that finds the device at another address updates the entry's host.

/** A camera config.json adds by its address. */
export interface AddedCamera {
  name: string;
  url: string;
  /** Its ONVIF id, once Varys knows it. */
  id?: string;
}

/** What Varys learned about a camera config.json adds, to keep in config.json. */
export interface CameraNews {
  name: string;
  /** Its ONVIF id, newly learned. */
  id?: string;
  /** Its address with the camera's new host in it. */
  url?: string;
  /** Its host before and now, for the log. */
  moved?: { from: string; to: string };
}

/** The host in an address, e.g. 192.168.1.40 in rtsp://admin:pw@192.168.1.40:554/stream1. */
function hostOf(url: string): string | undefined {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "" ? undefined : host;
  } catch {
    return undefined;
  }
}

/**
 * The address with another host, and everything else (user name and password, port, path) as
 * it was. Undefined when it has no host to change.
 */
export function withHost(url: string, host: string): string | undefined {
  const match = /^([a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]*@)?)(\[[^\]]*\]|[^:/?#]*)(.*)$/i.exec(url);
  if (match === null || (match[2] ?? "") === "") return undefined;
  return `${match[1] ?? ""}${host}${match[3] ?? ""}`;
}

/**
 * What to keep about each camera config.json adds, given the cameras found now: the id of one
 * found at its address, and the new address of one whose id is found elsewhere while it isn't
 * working. A camera that works stays where it is, as one camera may answer on two addresses.
 */
export function cameraNews(
  found: readonly FoundCamera[],
  cameras: readonly AddedCamera[],
  working: (name: string) => boolean,
): CameraNews[] {
  const news: CameraNews[] = [];
  // Only answers a camera sent for itself: anyone on the network can answer for any id.
  const firsthand = found.filter((each) => mayFollow(each.address, each.from));
  for (const camera of cameras) {
    const host = hostOf(camera.url);
    if (host === undefined) continue;
    if (camera.id === undefined) {
      const here = firsthand.filter((each) => each.address.toLowerCase() === host);
      const id = here[0]?.id;
      // Two answers from one address can't say which camera it is, and an id another camera
      // has is that camera's, which may have moved there.
      if (here.length !== 1 || id === undefined) continue;
      if (cameras.some((other) => other.id === id)) continue;
      news.push({ name: camera.name, id });
      continue;
    }
    if (working(camera.name)) continue;
    const there = firsthand.find((each) => each.id === camera.id);
    if (there === undefined || there.address.toLowerCase() === host) continue;
    // Another camera config.json adds at that address is that one's, not this one's.
    if (cameras.some((other) => other !== camera && hostOf(other.url) === there.address)) continue;
    const url = withHost(camera.url, there.address);
    if (url === undefined) continue;
    news.push({ name: camera.name, url, moved: { from: host, to: there.address } });
  }
  return news;
}

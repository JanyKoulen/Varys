import { connect, type TLSSocket } from "node:tls";
import { errorMessage } from "../core/unknown.js";
import { type LineServer, playLength, wavOf } from "./cast-lines.js";
import {
  type CastMessage,
  castNamespaces,
  createCastReader,
  DEFAULT_MEDIA_RECEIVER,
  encodeCastMessage,
} from "./cast-protocol.js";
import type { SpeechPlayer } from "./hub.js";
import { createTurnDown } from "./turn-down.js";

// A Cast speaker (Google Home, Nest, a speaker with Chromecast built in) as Varys's speaker.
// Cast plays an address rather than a live stream: Varys turns each line into a WAV file,
// serves it once at a secret address on the home network, and has Google's own player on the
// speaker play it. The player stays open for a minute after a line, so lines close together
// don't each start with the speaker's "connected" chime. Its microphone is Google's alone, so
// a room that talks to Varys through one needs another microphone, such as a spare phone.
// Which speakers are devices, found on the network or listed in config.json, is
// cast-speakers.ts.

/** Where a Cast speaker is. */
export interface CastAddress {
  address: string;
  port: number;
}

type Json = Record<string, unknown>;

/** Whether the line was stopped; read again after waiting, when it may have changed. */
const stopped = (signal: AbortSignal | undefined) => signal?.aborted === true;

/** An address as it goes in a URL: IPv4 as it is, IPv6 in brackets. */
export function hostOf(address: string): string {
  const plain = address.toLowerCase().startsWith("::ffff:") ? address.slice(7) : address;
  return plain.includes(":") ? `[${plain}]` : plain;
}

/** One open connection to the speaker, with Google's player running on it. */
interface Link {
  socket: TLSSocket;
  send(namespace: string, data: Json, to?: string): void;
  /** The next message on `namespace` that `fits`, within `ms`. */
  next(
    namespace: string,
    fits: (data: Json) => boolean,
    ms: number,
    signal?: AbortSignal,
  ): Promise<Json>;
  /** The player's id on the speaker, to send it media messages. */
  player: string;
  /** Its Cast session, to close it. */
  session: string;
  closed: boolean;
  /** Called with each status the speaker sends of itself, asked for or not. */
  onStatus?: (status: Json) => void;
  close(): void;
}

const SENDER = "sender-varys";
const RECEIVER = "receiver-0";
const HEARTBEAT_MS = 5000;
/**
 * A speaker that has answered none of this many pings in a row, nor sent anything else, is gone,
 * e.g. unplugged or off the network without closing the connection; Google's own apps give up
 * on it the same way.
 */
const SILENT_PINGS = 3;
/** How long after losing the speaker Varys starts watching what it plays again. */
const REWATCH_MS = 30_000;
/** How long Google's player stays open after a line, so the next one starts without a chime. */
const KEEP_OPEN_MS = 60_000;

function parse(message: CastMessage): Json | undefined {
  try {
    const data: unknown = JSON.parse(message.data);
    return typeof data === "object" && data !== null ? (data as Json) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The speaker answers, but can't fetch Varys's line from this computer: something on the
 * computer, most often its firewall, turns the speaker's request away. Not "can't be reached".
 */
export class CastFetchError extends Error {}

/** A Cast speaker that speaks Varys's lines, and turns down what else it plays. */
export interface CastPlayer extends SpeechPlayer {
  /**
   * Turns what the speaker plays for someone else, such as music from a phone, down while the
   * user may be talking to Varys, or back to the volume it had. Nothing playing, nothing to do.
   */
  quieter(on: boolean): Promise<void>;
  /**
   * Keeps an eye on what the speaker plays and calls `onBusy` with true while another app plays
   * there, such as music cast from a phone, and false once it is free again. Until `close`.
   */
  watch(onBusy: (busy: boolean) => void): void;
  /** The speaker is at another address now: its connections close, so the next go there. */
  moved(): void;
  close(): void;
}

/** A player that speaks Varys's lines on the Cast speaker at `where`. */
export function createCastSpeaker(options: {
  /** What the speaker is called, read each time it is said, as it may be renamed. */
  readonly name: string;
  /** Where the speaker is now; it may move to another address. */
  where: () => Promise<CastAddress | undefined>;
  lines: LineServer;
  log?: (line: string) => void;
  connectMs?: number;
  keepOpenMs?: number;
  maxQuieterMs?: number;
  /** How long after losing the speaker watching starts again. */
  rewatchMs?: number;
  /** How often Varys pings the speaker on an open connection. */
  heartbeatMs?: number;
}): CastPlayer {
  const log = options.log ?? (() => {});
  const connectMs = options.connectMs ?? 10_000;
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
  let link: Link | undefined;
  /** The player being started, which lines that come meanwhile share. */
  let opening: Promise<Link> | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let requestId = 0;
  const nextRequest = () => {
    requestId += 1;
    return requestId;
  };

  /** A connection to the speaker itself, which can ask how loud it is and start a player. */
  const connectTo = async (): Promise<Link> => {
    const where = await options.where();
    if (where === undefined) throw new Error(`${options.name} isn't on the network`);
    const socket = connect({
      host: where.address,
      port: where.port,
      // A Cast device's certificate is self-signed and no CA vouches for it. Google's senders
      // check who the device is through Cast's own device authentication instead, which Varys
      // doesn't do, so someone on the network could pose as the speaker (SECURITY.md).
      rejectUnauthorized: false,
      timeout: connectMs,
    });
    const waiting = new Set<{
      namespace: string;
      fits(data: Json): boolean;
      take(data: Json): void;
    }>();
    const failures = new Set<(error: Error) => void>();
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    /** Pings sent since the speaker last sent anything, and when it last did. */
    let unanswered = 0;
    let heard = Date.now();
    const current: Link = {
      socket,
      player: "",
      session: "",
      closed: false,
      send(namespace, data, to = RECEIVER) {
        if (current.closed) return;
        socket.write(
          encodeCastMessage({
            sourceId: SENDER,
            destinationId: to,
            namespace,
            data: JSON.stringify(data),
          }),
        );
      },
      next(namespace, fits, ms, signal) {
        return new Promise<Json>((resolve, reject) => {
          const waiter = {
            namespace,
            fits,
            take(data: Json) {
              settle();
              resolve(data);
            },
          };
          const fail = (error: Error) => {
            settle();
            reject(error);
          };
          const stopped = () => fail(new Error("stopped"));
          const timer = setTimeout(
            () => fail(new Error(`${options.name} didn't answer in time`)),
            ms,
          );
          const settle = () => {
            clearTimeout(timer);
            waiting.delete(waiter);
            failures.delete(fail);
            signal?.removeEventListener("abort", stopped);
          };
          waiting.add(waiter);
          failures.add(fail);
          signal?.addEventListener("abort", stopped, { once: true });
        });
      },
      close() {
        if (current.closed) return;
        current.closed = true;
        clearInterval(heartbeat);
        socket.destroy();
        const error = new Error(`${options.name} closed the connection`);
        for (const fail of [...failures]) fail(error);
      },
    };
    const read = createCastReader((message) => {
      const data = parse(message);
      if (data === undefined) return;
      if (message.namespace === castNamespaces.heartbeat && data.type === "PING") {
        current.send(castNamespaces.heartbeat, { type: "PONG" }, message.sourceId);
        return;
      }
      if (
        message.namespace === castNamespaces.connection &&
        data.type === "CLOSE" &&
        message.sourceId === current.player
      ) {
        // Someone else took the speaker, e.g. music from a phone.
        current.close();
        return;
      }
      if (message.namespace === castNamespaces.receiver && data.type === "RECEIVER_STATUS") {
        const status = data.status;
        if (typeof status === "object" && status !== null) current.onStatus?.(status as Json);
      }
      for (const waiter of waiting) {
        if (waiter.namespace === message.namespace && waiter.fits(data)) waiter.take(data);
      }
    });
    socket.on("data", (chunk: Buffer) => {
      unanswered = 0;
      heard = Date.now();
      try {
        read(chunk);
      } catch (error) {
        log(`${options.name}: ${errorMessage(error)}`);
        current.close();
      }
    });
    socket.on("error", (error) => {
      log(`${options.name}: ${error.message}`);
      current.close();
    });
    socket.on("timeout", () => current.close());
    socket.on("close", () => current.close());
    await new Promise<void>((resolve, reject) => {
      socket.once("secureConnect", () => {
        socket.setTimeout(0);
        heard = Date.now();
        heartbeat = setInterval(() => {
          // Gone without a word: the next line opens a new connection, not wait on this one.
          // Both, so a computer that was busy for a moment doesn't count as the speaker's silence.
          if (unanswered >= SILENT_PINGS && Date.now() - heard > heartbeatMs * SILENT_PINGS) {
            log(`${options.name}: stopped answering`);
            current.close();
            return;
          }
          current.send(castNamespaces.heartbeat, { type: "PING" });
          unanswered += 1;
        }, heartbeatMs);
        heartbeat.unref();
        resolve();
      });
      // Its own words are in the log; the user hears what it means.
      const unreachable = () =>
        reject(new Error(`${options.name} can't be reached on this network`));
      socket.once("error", unreachable);
      socket.once("close", unreachable);
    });

    current.send(castNamespaces.connection, { type: "CONNECT" });
    return current;
  };

  const open = async (): Promise<Link> => {
    const current = await connectTo();
    const launch = nextRequest();
    const status = current.next(
      castNamespaces.receiver,
      (data) => data.requestId === launch && data.type !== undefined,
      connectMs,
    );
    current.send(castNamespaces.receiver, {
      type: "LAUNCH",
      appId: DEFAULT_MEDIA_RECEIVER,
      requestId: launch,
    });
    // A speaker that never answers keeps the connection open, and each line would add another.
    const answer = await status.catch((error: unknown) => {
      current.close();
      throw error;
    });
    const apps = (answer.status as Json | undefined)?.applications;
    const app = Array.isArray(apps)
      ? (apps as Json[]).find((each) => each.appId === DEFAULT_MEDIA_RECEIVER)
      : undefined;
    if (answer.type !== "RECEIVER_STATUS" || app === undefined) {
      current.close();
      throw new Error(`${options.name} wouldn't start its player (${String(answer.type)})`);
    }
    current.player = String(app.transportId);
    current.session = String(app.sessionId);
    current.send(castNamespaces.connection, { type: "CONNECT" }, current.player);
    return current;
  };

  /** Closes Google's player, so the speaker is free for other things again. */
  const release = () => {
    const done = link;
    link = undefined;
    mine = false;
    if (done === undefined || done.closed) return;
    done.send(castNamespaces.receiver, {
      type: "STOP",
      sessionId: done.session,
      requestId: nextRequest(),
    });
    setTimeout(() => done.close(), 500).unref();
  };

  const playOn = async (current: Link, url: string, lengthMs: number, signal?: AbortSignal) => {
    const load = nextRequest();
    const started = current.next(
      castNamespaces.media,
      (data) => data.requestId === load,
      connectMs,
      signal,
    );
    current.send(
      castNamespaces.media,
      {
        type: "LOAD",
        requestId: load,
        autoplay: true,
        media: { contentId: url, contentType: "audio/wav", streamType: "BUFFERED" },
      },
      current.player,
    );
    const answer = await started;
    // The speaker couldn't fetch the line it was given.
    if (answer.type === "LOAD_FAILED") {
      throw new CastFetchError(`${options.name} couldn't get Varys's voice from this computer`);
    }
    if (answer.type !== "MEDIA_STATUS") {
      throw new Error(`${options.name} couldn't play the line (${String(answer.type)})`);
    }
    const media = (answer.status as Json[] | undefined)?.[0];
    const mediaSession = media?.mediaSessionId;
    const stop = () =>
      current.send(
        castNamespaces.media,
        { type: "STOP", mediaSessionId: mediaSession, requestId: nextRequest() },
        current.player,
      );
    signal?.addEventListener("abort", stop, { once: true });
    try {
      // Played once the player goes idle again: finished, stopped or failed.
      const ended = await current.next(
        castNamespaces.media,
        (data) =>
          Array.isArray(data.status) &&
          (data.status as Json[]).some(
            (each) =>
              each.mediaSessionId === mediaSession &&
              each.playerState === "IDLE" &&
              each.idleReason !== undefined,
          ),
        lengthMs + connectMs,
        signal,
      );
      const reason = (ended.status as Json[]).find(
        (each) => each.mediaSessionId === mediaSession,
      )?.idleReason;
      // Started, then it couldn't get the rest of the line: it wasn't heard.
      if (reason === "ERROR" && !stopped(signal)) {
        throw new CastFetchError(`${options.name} couldn't get Varys's voice from this computer`);
      }
    } finally {
      signal?.removeEventListener("abort", stop);
    }
  };

  /** The speaker's own state: its volume and the apps running on it. */
  const receiverStatus = async (current: Link): Promise<Json> => {
    const asked = nextRequest();
    const answer = current.next(
      castNamespaces.receiver,
      (data) => data.requestId === asked && data.type === "RECEIVER_STATUS",
      connectMs,
    );
    current.send(castNamespaces.receiver, { type: "GET_STATUS", requestId: asked });
    const status = (await answer).status;
    return typeof status === "object" && status !== null ? (status as Json) : {};
  };
  const levelOf = (status: Json): number | undefined => {
    const volume = status.volume as Json | undefined;
    const level = Number(volume?.level);
    return volume?.muted === true || !Number.isFinite(level) ? undefined : level;
  };
  const setLevel = async (current: Link, level: number) => {
    const asked = nextRequest();
    const answer = current.next(
      castNamespaces.receiver,
      (data) => data.requestId === asked,
      connectMs,
    );
    current.send(castNamespaces.receiver, {
      type: "SET_VOLUME",
      volume: { level },
      requestId: asked,
    });
    await answer;
  };

  /** Varys's own player runs on the speaker, or is starting: from a line until it is released. */
  let mine = false;
  /** Whether a status shows another app on the speaker: not its idle screen, not Varys. */
  const othersIn = (status: Json): boolean => {
    const apps = Array.isArray(status.applications) ? (status.applications as Json[]) : [];
    return apps.some(
      (app) =>
        app.isIdleScreen !== true &&
        app.sessionId !== link?.session &&
        // Google's player starting for Varys's line, before its session is known.
        !(mine && app.appId === DEFAULT_MEDIA_RECEIVER),
    );
  };

  /** A connection for the volume alone, open while the speaker is turned down. */
  let control: Link | undefined;
  const controlLink = async () => {
    if (watcher !== undefined && !watcher.closed) return watcher;
    control = control === undefined || control.closed ? await connectTo() : control;
    return control;
  };

  /** The connection that hears what the speaker plays, while something watches it. */
  let watcher: Link | undefined;
  let watching: ((busy: boolean) => void) | undefined;
  let busy = false;
  let rewatch: ReturnType<typeof setTimeout> | undefined;
  let ended = false;
  const tell = (now: boolean) => {
    if (now === busy) return;
    busy = now;
    watching?.(now);
  };
  const watchAgainLater = () => {
    if (ended) return;
    rewatch = setTimeout(() => void startWatching(), options.rewatchMs ?? REWATCH_MS);
    rewatch.unref();
  };
  const startWatching = async () => {
    if (ended || watching === undefined) return;
    let opened: Link;
    try {
      opened = await connectTo();
    } catch {
      watchAgainLater();
      return;
    }
    if (ended) {
      opened.close();
      return;
    }
    watcher = opened;
    opened.onStatus = (status) => {
      if (!mine || othersIn(status)) tell(othersIn(status));
    };
    opened.socket.once("close", () => {
      if (watcher === opened) watcher = undefined;
      // Can't tell what it plays now: not busy, as before it was watched.
      tell(false);
      watchAgainLater();
    });
    try {
      tell(othersIn(await receiverStatus(opened)));
    } catch {
      // A speaker that never said how it is: the connection goes, and its closing watches
      // again later. Left open, each try would add one more connection to the speaker.
      opened.close();
    }
  };
  const turnDown = createTurnDown(
    {
      async playing() {
        // Varys's own player doesn't count: its lines aren't someone else's sound.
        return othersIn(await receiverStatus(await controlLink()));
      },
      read: async () => levelOf(await receiverStatus(await controlLink())),
      write: async (level) => setLevel(await controlLink(), level),
    },
    {
      log: (line) => log(`${options.name}: ${line}`),
      maxMs: options.maxQuieterMs,
    },
  );
  const quieter = async (on: boolean) => {
    await turnDown(on);
    if (!turnDown.down) {
      control?.close();
      control = undefined;
    }
  };

  return {
    quieter,
    watch(onBusy) {
      watching = onBusy;
      void startWatching();
    },
    moved() {
      // Nothing answers at the old address, so there is no player there to stop.
      link?.close();
      link = undefined;
      mine = false;
      control?.close();
      control = undefined;
      // Watching starts again, at the new address.
      watcher?.close();
    },
    async play(audio, signal) {
      const wav = await wavOf(audio, signal);
      if (wav === undefined || signal?.aborted === true) return;
      // Varys's own line plays at the speaker's own volume.
      if (turnDown.down) await quieter(false);
      clearTimeout(idle);
      mine = true;
      const path = options.lines.offer(wav);
      try {
        if (link === undefined || link.closed) {
          // Two lines at once, such as a chime and a reply, start one player, not two.
          opening ??= open().finally(() => {
            opening = undefined;
          });
          link = await opening;
        }
        const current = link;
        const port = await options.lines.port();
        // The address this computer has on the speaker's network.
        const url = `http://${hostOf(current.socket.localAddress ?? "")}:${port}${path}`;
        await playOn(current, url, playLength(wav), signal);
      } catch (error) {
        // Stopped while it played: nothing went wrong.
        if (stopped(signal)) return;
        link?.close();
        link = undefined;
        throw error;
      } finally {
        options.lines.drop(path);
        idle = setTimeout(release, options.keepOpenMs ?? KEEP_OPEN_MS);
        idle.unref();
      }
    },
    close() {
      ended = true;
      clearTimeout(idle);
      clearTimeout(rewatch);
      release();
      void quieter(false).finally(() => watcher?.close());
    },
  };
}

import { get } from "node:http";
import type { AddressInfo } from "node:net";
import { createServer, type Server, type TLSSocket } from "node:tls";
import {
  type CastMessage,
  castNamespaces,
  createCastReader,
  encodeCastMessage,
} from "../../src/sensors/cast-protocol.js";
import { createSelfSignedCertificate } from "../../src/server/certificate.js";

const credentials = createSelfSignedCertificate({ hostnames: ["localhost"], addresses: [] });

export function fetch(url: string): Promise<{ status: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    get(url, (response) => {
      const parts: Buffer[] = [];
      response.on("data", (part: Buffer) => parts.push(part));
      response.on("end", () =>
        resolve({ status: response.statusCode ?? 0, body: Buffer.concat(parts) }),
      );
    }).on("error", reject);
  });
}

/**
 * A stand-in for a Google Home: starts its player when asked, fetches the line it is given,
 * then says it finished, or stops when told to; it says the load failed when it can't fetch the
 * line, and with `breaks`, that the line broke off after it started. It tells its volume and the apps playing on it
 * (`playing`, such as music from a phone), and sets its volume when told to. `play` starts or
 * stops another app later, and tells every sender, as a real speaker does.
 */
export async function fakeSpeaker(
  options: {
    finishes?: boolean;
    playing?: string;
    breaks?: boolean;
    /** False for a speaker that takes connections but never says how it is. */
    tellsStatus?: boolean;
    /** False for a speaker that never answers when asked to start its player. */
    startsPlayer?: boolean;
  } = {},
) {
  const seen: { namespace: string; type: unknown; to: string }[] = [];
  const volume = { level: 0.8 };
  let playing = options.playing;
  const apps = () =>
    playing === undefined ? [] : [{ appId: playing, sessionId: "music-1", isIdleScreen: false }];
  const senders = new Set<TLSSocket>();
  const fetched: { status: number; body: Buffer }[] = [];
  let launches = 0;
  let pings = 0;
  /** Connections the speaker stopped answering on, as when it drops off the network. */
  const hung = new Set<TLSSocket>();
  const server: Server = createServer(credentials, (socket: TLSSocket) => {
    senders.add(socket);
    socket.on("close", () => senders.delete(socket));
    // A sender may drop the connection mid-handshake, as Varys does when it closes.
    socket.on("error", () => {});
    const send = (from: string, namespace: string, data: object) =>
      socket.write(
        encodeCastMessage({
          sourceId: from,
          destinationId: "sender-varys",
          namespace,
          data: JSON.stringify(data),
        }),
      );
    const status = (requestId: number, state: string, idleReason?: string) =>
      send("web-1", castNamespaces.media, {
        type: "MEDIA_STATUS",
        requestId,
        status: [{ mediaSessionId: 7, playerState: state, ...(idleReason ? { idleReason } : {}) }],
      });
    socket.on(
      "data",
      createCastReader(async (message: CastMessage) => {
        if (hung.has(socket)) return;
        const data = JSON.parse(message.data) as Record<string, unknown>;
        if (data.type === "PING") {
          pings += 1;
          send(message.destinationId, castNamespaces.heartbeat, { type: "PONG" });
          return;
        }
        seen.push({ namespace: message.namespace, type: data.type, to: message.destinationId });
        if (data.type === "GET_STATUS" && options.tellsStatus === false) return;
        if (data.type === "GET_STATUS" || data.type === "SET_VOLUME") {
          if (data.type === "SET_VOLUME") {
            volume.level = (data.volume as { level: number }).level;
          }
          send("receiver-0", castNamespaces.receiver, {
            type: "RECEIVER_STATUS",
            requestId: data.requestId,
            status: { applications: apps(), volume: { level: volume.level, muted: false } },
          });
        } else if (data.type === "LAUNCH") {
          launches += 1;
          if (options.startsPlayer === false) return;
          // Every other sender hears that Google's player started, as on a real speaker.
          for (const other of senders) {
            if (other === socket) continue;
            other.write(
              encodeCastMessage({
                sourceId: "receiver-0",
                destinationId: "*",
                namespace: castNamespaces.receiver,
                data: JSON.stringify({
                  type: "RECEIVER_STATUS",
                  requestId: 0,
                  status: {
                    applications: [
                      { appId: "CC1AD845", sessionId: "s-1", isIdleScreen: false },
                      ...apps(),
                    ],
                  },
                }),
              }),
            );
          }
          send("receiver-0", castNamespaces.receiver, {
            type: "RECEIVER_STATUS",
            requestId: data.requestId,
            status: {
              applications: [{ appId: "CC1AD845", transportId: "web-1", sessionId: "s-1" }],
            },
          });
        } else if (data.type === "LOAD") {
          const media = data.media as { contentId: string };
          const got = await fetch(media.contentId).catch(() => undefined);
          // As a real speaker does when the computer turns it away, e.g. by its firewall.
          if (got === undefined || got.status !== 200) {
            send("web-1", castNamespaces.media, { type: "LOAD_FAILED", requestId: data.requestId });
            return;
          }
          fetched.push(got);
          status(Number(data.requestId), "PLAYING");
          if (options.breaks === true) {
            setTimeout(() => status(0, "IDLE", "ERROR"), 20);
            return;
          }
          if (options.finishes !== false) setTimeout(() => status(0, "IDLE", "FINISHED"), 20);
        } else if (data.type === "STOP" && message.namespace === castNamespaces.media) {
          status(Number(data.requestId), "IDLE", "CANCELLED");
        }
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    server,
    seen,
    fetched,
    launches: () => launches,
    /** Pings it answered. */
    pings: () => pings,
    /** Connections open to it now. */
    connections: () => senders.size,
    /** Stops answering on every open connection, without closing them. */
    hang() {
      for (const socket of senders) hung.add(socket);
    },
    volume,
    play(app: string | undefined) {
      playing = app;
      for (const socket of senders) {
        socket.write(
          encodeCastMessage({
            sourceId: "receiver-0",
            destinationId: "*",
            namespace: castNamespaces.receiver,
            data: JSON.stringify({
              type: "RECEIVER_STATUS",
              requestId: 0,
              status: { applications: apps(), volume: { level: volume.level, muted: false } },
            }),
          }),
        );
      }
    },
    where: async () => ({ address: "127.0.0.1", port: (server.address() as AddressInfo).port }),
  };
}

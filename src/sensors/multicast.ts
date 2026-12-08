import { createSocket } from "node:dgram";

// The one way Varys asks the home network who is there: a message sent to a multicast group,
// sent again a moment later in case one got lost, and every answer heard until the time is up.

/** How long after the first message the second is sent. */
const AGAIN_MS = 500;

/**
 * Sends `message` to the multicast `group` on `port` and hands each answer to `heard` for
 * `waitMs`. With `join`, it listens on that port with the group joined, so it also hears
 * answers sent to the group; otherwise it hears only those sent straight back. Resolves true
 * when the time is up, false as soon as the socket fails. Never throws.
 */
export function multicast({
  message,
  group,
  port,
  waitMs,
  heard,
  join = false,
}: {
  message: Buffer;
  group: string;
  port: number;
  waitMs: number;
  heard: (packet: Buffer, from: string) => void;
  join?: boolean;
}): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createSocket({ type: "udp4", reuseAddr: true });
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    let again: NodeJS.Timeout | undefined;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(again);
      socket.close();
      resolve(ok);
    };
    socket.on("error", () => finish(false));
    socket.on("message", (packet, from) => heard(packet, from.address));
    socket.bind(join ? port : 0, () => {
      if (join) {
        try {
          socket.addMembership(group);
        } catch {
          finish(false);
          return;
        }
      }
      const send = () =>
        socket.send(message, port, group, (error) => {
          if (error !== null) finish(false);
        });
      send();
      again = setTimeout(send, AGAIN_MS);
      timer = setTimeout(() => finish(true), waitMs);
    });
  });
}

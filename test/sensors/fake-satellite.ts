import { createServer, type Server, type Socket } from "node:net";
import {
  createEventReader,
  encodeEvent,
  type WyomingEvent,
} from "../../src/sensors/wyoming-protocol.js";

/** A satellite as wyoming-satellite runs one: it streams its microphone once asked to. */
export function fakeSatellite(options: { refuse?: boolean; garbage?: boolean } = {}) {
  const received: WyomingEvent[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    // Varys may hang up first.
    socket.on("error", () => {});
    if (options.refuse === true) {
      socket.destroy();
      return;
    }
    const read = createEventReader();
    let streaming: ReturnType<typeof setInterval> | undefined;
    socket.on("data", (chunk) => {
      for (const event of read(chunk)) {
        received.push(event);
        if (event.type === "run-satellite") {
          if (options.garbage === true) {
            socket.write("this is not json\n");
            continue;
          }
          socket.write(
            encodeEvent({
              type: "run-pipeline",
              data: { start_stage: "wake", snd_format: { rate: 16000, width: 2, channels: 1 } },
            }),
          );
          const payload = Buffer.alloc(640);
          for (let i = 0; i < 320; i++) payload.writeInt16LE(1500, i * 2);
          streaming = setInterval(() => {
            socket.write(
              encodeEvent({
                type: "audio-chunk",
                data: { rate: 16000, width: 2, channels: 1 },
                payload,
              }),
            );
          }, 20);
        }
        if (event.type === "audio-stop") socket.write(encodeEvent({ type: "played", data: {} }));
      }
    });
    socket.on("close", () => {
      clearInterval(streaming);
      sockets.delete(socket);
    });
  });
  return {
    received,
    async listen(): Promise<string> {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      return `127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

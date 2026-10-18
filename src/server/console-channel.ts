import { type ConsoleServerMessage, consoleClientMessage } from "../console/protocol.js";
import type { SocketChannel } from "./https-server.js";
import { createInvalidMessageLimiter, parseJsonMessage, sendJson } from "./socket.js";

export interface ConsoleChannelOptions {
  sensorUrls: () => string[];
}

export function createConsoleChannel(options: ConsoleChannelOptions): SocketChannel {
  return {
    localOnly: true,
    maxPayload: 64 * 1024,
    accept(socket) {
      const send = (message: ConsoleServerMessage) => sendJson(socket, message);
      const status = () => send({ type: "status", sensorUrls: options.sensorUrls() });
      const invalid = createInvalidMessageLimiter(socket);

      socket.on("message", (data, isBinary) => {
        const message = parseJsonMessage(consoleClientMessage, data, isBinary);
        if (message === undefined) {
          invalid();
          return;
        }
        switch (message.type) {
          case "refresh":
            status();
            break;
        }
      });
      status();
    },
  };
}

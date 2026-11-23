import { createRetry } from "../../sensors/page/retry";
import { pageWakeups } from "../../sensors/page/wakeups";
import {
  type ConsoleClientMessage,
  type ConsoleServerMessage,
  consoleServerMessage,
} from "../protocol";

export interface ConsoleConnection {
  send(message: ConsoleClientMessage): void;
}

export interface ConsoleConnectionHandlers {
  onMessage(message: ConsoleServerMessage): void;
  onState(connected: boolean): void;
}

/**
 * Keeps a WebSocket to the server open, reconnecting with backoff, at once when back online.
 * `protocols` carry the console's key (console/protocol.ts).
 */
export function connectConsole(
  protocols: string[],
  handlers: ConsoleConnectionHandlers,
): ConsoleConnection {
  let socket: WebSocket | undefined;

  const open = () => {
    const next = new WebSocket(
      `${location.protocol === "http:" ? "ws" : "wss"}://${location.host}/ws/console`,
      protocols,
    );
    socket = next;
    next.addEventListener("open", () => {
      retry.succeeded();
      handlers.onState(true);
    });
    next.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      let value: unknown;
      try {
        value = JSON.parse(event.data);
      } catch {
        return;
      }
      const parsed = consoleServerMessage.safeParse(value);
      if (parsed.success) handlers.onMessage(parsed.data);
    });
    next.addEventListener("close", () => {
      handlers.onState(false);
      retry.schedule();
    });
  };
  const retry = createRetry(open, { firstMs: 500, maxMs: 10_000, wakeups: pageWakeups });
  open();

  return {
    send(message) {
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
    },
  };
}

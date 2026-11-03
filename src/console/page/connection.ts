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

/** Keeps a WebSocket to the server open, reconnecting with backoff. */
export function connectConsole(handlers: ConsoleConnectionHandlers): ConsoleConnection {
  let socket: WebSocket | undefined;
  let retryDelay = 500;

  const open = () => {
    const next = new WebSocket(
      `${location.protocol === "http:" ? "ws" : "wss"}://${location.host}/ws/console`,
    );
    socket = next;
    next.addEventListener("open", () => {
      retryDelay = 500;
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
      setTimeout(open, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 10_000);
    });
  };
  open();

  return {
    send(message) {
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
    },
  };
}

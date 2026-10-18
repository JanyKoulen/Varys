import {
  CLOSE_REJECTED,
  CLOSE_REPLACED,
  CLOSE_REVOKED,
  type SensorClientMessage,
  type SensorServerMessage,
  sensorServerMessage,
} from "../protocol";

const TOKEN_KEY = "varys.deviceToken";

export type LinkState =
  | { kind: "connecting" }
  | { kind: "ready"; deviceId: string; name: string }
  | { kind: "offline" }
  | { kind: "rejected"; message: string }
  | { kind: "revoked" };

export interface LinkHandlers {
  onState(state: LinkState): void;
}

export interface SensorLink {
  close(): void;
}

export function storedDeviceToken(): string | undefined {
  return localStorage.getItem(TOKEN_KEY) ?? undefined;
}

/** Takes a one-time pairing token from the URL fragment and removes it from the address bar. */
export function takePairingToken(): string | undefined {
  const match = /^#pair=([A-Za-z0-9_-]+)$/.exec(location.hash);
  if (match === null) return undefined;
  history.replaceState(null, "", location.pathname + location.search);
  return match[1];
}

function parse(data: unknown): SensorServerMessage | undefined {
  if (typeof data !== "string") return undefined;
  try {
    const result = sensorServerMessage.safeParse(JSON.parse(data));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

export type LinkAuth = { pairingToken: string; name: string } | { deviceToken: string };

/** Connects to the computer, pairing first if needed, and reconnects when the network drops. */
export function openSensorLink(initialAuth: LinkAuth, handlers: LinkHandlers): SensorLink {
  let auth = initialAuth;
  let socket: WebSocket | undefined;
  let stopped = false;
  let retryDelay = 1000;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  const stop = (state: LinkState) => {
    stopped = true;
    handlers.onState(state);
  };

  const open = () => {
    handlers.onState({ kind: "connecting" });
    const next = new WebSocket(`wss://${location.host}/ws/sensor`);
    socket = next;
    const send = (message: SensorClientMessage) => next.send(JSON.stringify(message));

    next.addEventListener("open", () => {
      if ("pairingToken" in auth) {
        send({ type: "pair", pairingToken: auth.pairingToken, name: auth.name });
      } else {
        send({ type: "hello", deviceToken: auth.deviceToken });
      }
    });

    next.addEventListener("message", (event) => {
      const message = parse(event.data);
      if (message === undefined) return;
      switch (message.type) {
        case "paired":
          localStorage.setItem(TOKEN_KEY, message.deviceToken);
          auth = { deviceToken: message.deviceToken };
          retryDelay = 1000;
          handlers.onState({ kind: "ready", deviceId: message.deviceId, name: message.name });
          break;
        case "welcome":
          retryDelay = 1000;
          handlers.onState({ kind: "ready", deviceId: message.deviceId, name: message.name });
          break;
        case "rejected":
          if (message.reason === "unknown-device") localStorage.removeItem(TOKEN_KEY);
          stop({
            kind: "rejected",
            message:
              message.reason === "invalid-pairing-code"
                ? "This QR code was already used or has expired. Create a new one in the Varys console."
                : "This phone is no longer paired. Scan a new QR code from the Varys console.",
          });
          break;
        case "revoked":
          localStorage.removeItem(TOKEN_KEY);
          stop({ kind: "revoked" });
          break;
      }
    });

    next.addEventListener("close", (event) => {
      if (socket !== next || stopped) return;
      if (event.code === CLOSE_REPLACED) {
        stop({ kind: "rejected", message: "This phone is connected in another tab." });
        return;
      }
      if (event.code === CLOSE_REVOKED || event.code === CLOSE_REJECTED) {
        stop({ kind: "rejected", message: event.reason || "The computer closed the connection." });
        return;
      }
      handlers.onState({ kind: "offline" });
      retryTimer = setTimeout(open, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 15_000);
    });
  };
  open();

  return {
    close() {
      stopped = true;
      clearTimeout(retryTimer);
      socket?.close(1000, "Stopped");
    },
  };
}

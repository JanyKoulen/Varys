import { type PlaybackChunk, playbackMessage } from "../binary";
import {
  CLOSE_REJECTED,
  CLOSE_REPLACED,
  CLOSE_REVOKED,
  type RejectionReason,
  type SensorClientMessage,
  type SensorServerMessage,
  type SensorUpdateMessage,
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
  onPlayback?(chunk: PlaybackChunk): void;
  onPlayEnd?(streamId: number): void;
  onPlayStop?(streamId: number): void;
}

export interface SensorLink {
  readonly ready: boolean;
  send(message: SensorUpdateMessage): void;
  sendBinary(bytes: Uint8Array<ArrayBuffer>): void;
  /** Bytes queued on the socket; callers skip frames when the network falls behind. */
  bufferedAmount(): number;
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

const rejectionText: Record<RejectionReason, string> = {
  "invalid-pairing-code":
    "This QR code was already used or has expired. Create a new one in the Varys console.",
  "unknown-device": "This phone is no longer paired. Scan a new QR code from the Varys console.",
  "not-local": "Only the Varys console on the computer itself can use its camera this way.",
};

export type LinkAuth =
  | { pairingToken: string; name: string }
  | { deviceToken: string }
  | { local: true };

/** Connects to the computer, pairing first if needed, and reconnects when the network drops. */
export function openSensorLink(initialAuth: LinkAuth, handlers: LinkHandlers): SensorLink {
  let auth = initialAuth;
  let socket: WebSocket | undefined;
  let stopped = false;
  let retryDelay = 1000;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let ready = false;

  const stop = (state: LinkState) => {
    stopped = true;
    handlers.onState(state);
  };

  const open = () => {
    handlers.onState({ kind: "connecting" });
    const next = new WebSocket(`wss://${location.host}/ws/sensor`);
    next.binaryType = "arraybuffer";
    socket = next;
    ready = false;
    const send = (message: SensorClientMessage) => next.send(JSON.stringify(message));

    next.addEventListener("open", () => {
      if ("local" in auth) {
        send({ type: "hello-local" });
      } else if ("pairingToken" in auth) {
        send({ type: "pair", pairingToken: auth.pairingToken, name: auth.name });
      } else {
        send({ type: "hello", deviceToken: auth.deviceToken });
      }
    });

    next.addEventListener("message", (event) => {
      if (event.data instanceof ArrayBuffer) {
        const chunk = playbackMessage.safeParse(new Uint8Array(event.data));
        if (chunk.success) handlers.onPlayback?.(chunk.data);
        return;
      }
      const message = parse(event.data);
      if (message === undefined) return;
      switch (message.type) {
        case "paired":
          localStorage.setItem(TOKEN_KEY, message.deviceToken);
          auth = { deviceToken: message.deviceToken };
          retryDelay = 1000;
          ready = true;
          handlers.onState({ kind: "ready", deviceId: message.deviceId, name: message.name });
          break;
        case "welcome":
          retryDelay = 1000;
          ready = true;
          handlers.onState({ kind: "ready", deviceId: message.deviceId, name: message.name });
          break;
        case "rejected":
          if (message.reason === "unknown-device") localStorage.removeItem(TOKEN_KEY);
          stop({ kind: "rejected", message: rejectionText[message.reason] });
          break;
        case "revoked":
          localStorage.removeItem(TOKEN_KEY);
          stop({ kind: "revoked" });
          break;
        case "play-end":
          handlers.onPlayEnd?.(message.streamId);
          break;
        case "play-stop":
          handlers.onPlayStop?.(message.streamId);
          break;
      }
    });

    next.addEventListener("close", (event) => {
      if (socket !== next) return;
      ready = false;
      if (stopped) return;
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
    get ready() {
      return ready;
    },
    send(message) {
      if (ready && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
    },
    sendBinary(bytes) {
      if (ready && socket?.readyState === WebSocket.OPEN) socket.send(bytes);
    },
    bufferedAmount: () => socket?.bufferedAmount ?? 0,
    close() {
      stopped = true;
      clearTimeout(retryTimer);
      socket?.close(1000, "Stopped");
    },
  };
}

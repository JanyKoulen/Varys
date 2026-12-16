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
import { keepOrigins } from "./other-ways";
import { createRetry } from "./retry";
import { pageWakeups } from "./wakeups";

// The page's WebSocket to the computer: pairs with a one-time code and then signs in with the
// device token it was given, which is kept in the browser. It reconnects whenever the network comes
// back, and stops for good when the computer forgets the device.

const TOKEN_KEY = "varys.deviceToken";

export type LinkState =
  | { kind: "connecting" }
  | { kind: "ready"; deviceId: string; name: string }
  | { kind: "offline" }
  | { kind: "rejected"; message: string }
  | { kind: "revoked" };

export interface LinkHandlers {
  onState(state: LinkState): void;
  onCallAnswer?(callId: number, sdp: string): void;
  /** Varys asks for one full-quality photo, to be sent back with this id. */
  onTakePhoto?(photoId: number): void;
  /**
   * A paired page has failed to reach the computer this many times in a row since it last
   * did: the way it is on may have stopped working.
   */
  onLost?(failures: number): void;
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

/** Keeps a device token the page was handed when it moved here from another way. */
export function storeDeviceToken(token: string): void {
  localStorage.setItem(TOKEN_KEY, token);
}

const PAIRING_KEY = "varys-pairing";
/** As long as the computer keeps a pairing code. */
const PAIRING_KEPT_MS = 10 * 60 * 1000;

/**
 * Takes a one-time pairing token from the URL fragment and removes it from the address bar. It
 * is kept for this tab until it is used or expires: the phone leaves for Settings to trust
 * Varys's certificate, and the browser may load the page again when it comes back.
 */
export function takePairingToken(): string | undefined {
  // The page on plain HTTP hands the code over with GUIDED_MARK (trust-guide.ts) after it.
  const match = /^#pair=([A-Za-z0-9_-]+)(?:&guided)?$/.exec(location.hash);
  if (match !== null) {
    history.replaceState(null, "", location.pathname + location.search);
    try {
      sessionStorage.setItem(
        PAIRING_KEY,
        JSON.stringify({ token: match[1], until: Date.now() + PAIRING_KEPT_MS }),
      );
    } catch {
      // Private browsing may refuse; the code still works on this load.
    }
    return match[1];
  }
  try {
    const kept: unknown = JSON.parse(sessionStorage.getItem(PAIRING_KEY) ?? "null");
    if (
      typeof kept === "object" &&
      kept !== null &&
      "token" in kept &&
      "until" in kept &&
      typeof kept.token === "string" &&
      /^[A-Za-z0-9_-]+$/.test(kept.token) &&
      typeof kept.until === "number" &&
      kept.until > Date.now()
    ) {
      return kept.token;
    }
    sessionStorage.removeItem(PAIRING_KEY);
  } catch {
    // Nothing kept.
  }
  return undefined;
}

/** The pairing code was used, or the page moved on with it: forget it. */
export function forgetPairingToken(): void {
  try {
    sessionStorage.removeItem(PAIRING_KEY);
  } catch {
    // Nothing kept.
  }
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
  "unsupported-protocol": "This page is newer than Varys on the computer. Update Varys there.",
};

export type LinkAuth =
  | { pairingToken: string; name: string }
  | { deviceToken: string }
  /** The console on the computer itself; `protocols` carry its key (console/protocol.ts). */
  | { local: true; protocols: string[] };

/** Connects to the computer, pairing first if needed, and reconnects when the network drops. */
export function openSensorLink(initialAuth: LinkAuth, handlers: LinkHandlers): SensorLink {
  let auth = initialAuth;
  let socket: WebSocket | undefined;
  let stopped = false;
  let ready = false;
  /** Tries in a row that didn't reach the computer. */
  let failures = 0;

  const stop = (state: LinkState) => {
    stopped = true;
    handlers.onState(state);
  };

  const open = () => {
    if (stopped) return;
    handlers.onState({ kind: "connecting" });
    const next = new WebSocket(
      `${location.protocol === "http:" ? "ws" : "wss"}://${location.host}/ws/sensor`,
      "local" in auth ? auth.protocols : undefined,
    );
    next.binaryType = "arraybuffer";
    socket = next;
    ready = false;
    const send = (message: SensorClientMessage) => next.send(JSON.stringify(message));

    next.addEventListener("open", () => {
      if ("local" in auth) {
        send({ type: "hello-local" });
      } else if ("pairingToken" in auth) {
        // The computer spends the code on this try, whatever comes of it.
        forgetPairingToken();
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
          if (message.origins !== undefined) keepOrigins(localStorage, message.origins);
          failures = 0;
          retry.succeeded();
          ready = true;
          handlers.onState({ kind: "ready", deviceId: message.deviceId, name: message.name });
          break;
        case "welcome":
          if (message.origins !== undefined) keepOrigins(localStorage, message.origins);
          failures = 0;
          retry.succeeded();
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
        case "call-answer":
          handlers.onCallAnswer?.(message.callId, message.sdp);
          break;
        case "take-photo":
          handlers.onTakePhoto?.(message.photoId);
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
      if ("deviceToken" in auth) {
        failures += 1;
        handlers.onLost?.(failures);
      }
      retry.schedule();
    });
  };
  const retry = createRetry(open, { firstMs: 1000, maxMs: 15_000, wakeups: pageWakeups });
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
      retry.stop();
      socket?.close(1000, "Stopped");
    },
  };
}

import type { SensorLink } from "./link";
import { voiceBlocked } from "./media-problem";

/**
 * Host candidates on a home network gather almost at once; the browser can take seconds
 * more to declare gathering complete, so the offer goes out shortly after the first one.
 */
const AFTER_FIRST_CANDIDATE_MS = 300;
const GATHER_TIMEOUT_MS = 2000;
const STATS_INTERVAL_MS = 5000;

export interface Call {
  /** Varys's answer to an offer; answers to an earlier call are ignored. */
  answered(callId: number, sdp: string): void;
  stop(): void;
}

export interface CallOptions {
  /** Sent to Varys; without one the call only plays Varys's voice. */
  microphone: MediaStreamTrack | undefined;
  /** Plays Varys's voice. The browser cancels its echo from the microphone. */
  output: HTMLAudioElement;
  /** The connection broke while the socket to Varys may still be up. */
  onFailed(): void;
  /** Shows what went wrong; an empty message takes it away again. */
  onError(message: string): void;
}

let nextCallId = 1;

function gathered(connection: RTCPeerConnection): Promise<void> {
  if (connection.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    let timer = setTimeout(resolve, GATHER_TIMEOUT_MS);
    let seen = false;
    connection.addEventListener("icecandidate", (event) => {
      if (event.candidate === null || seen) return;
      seen = true;
      clearTimeout(timer);
      timer = setTimeout(resolve, AFTER_FIRST_CANDIDATE_MS);
    });
    connection.addEventListener("icegatheringstatechange", () => {
      if (connection.iceGatheringState !== "complete") return;
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Carries the microphone to Varys and Varys's voice back over WebRTC, as a video call does:
 * Opus, the browser's jitter buffer, and echo cancellation that knows what the speaker plays.
 * Varys is on the same network, so no STUN or TURN servers are needed.
 */
export function startCall(link: SensorLink, options: CallOptions): Call {
  const callId = nextCallId++;
  const connection = new RTCPeerConnection();
  if (options.microphone !== undefined) {
    connection.addTransceiver(options.microphone, { direction: "sendrecv" });
  } else {
    connection.addTransceiver("audio", { direction: "sendrecv" });
  }
  let stopped = false;

  connection.addEventListener("track", (event) => {
    options.output.srcObject = new MediaStream([event.track]);
    options.output.play().catch((error: unknown) => {
      if (!(error instanceof DOMException && error.name === "NotAllowedError")) {
        options.onError(
          `Varys's voice couldn't play: ${error instanceof Error ? error.message : error}`,
        );
        return;
      }
      // Browsers let a page play sound once the user has touched it.
      options.onError(voiceBlocked);
      document.addEventListener(
        "pointerdown",
        () => {
          options.output.play().then(
            () => options.onError(""),
            () => undefined,
          );
        },
        { once: true },
      );
    });
  });
  connection.addEventListener("connectionstatechange", () => {
    if (!stopped && connection.connectionState === "failed") options.onFailed();
  });

  const offer = async () => {
    await connection.setLocalDescription(await connection.createOffer());
    await gathered(connection);
    const sdp = connection.localDescription?.sdp;
    if (sdp !== undefined && !stopped) link.send({ type: "call-offer", callId, sdp });
  };
  offer().catch((error: unknown) => {
    options.onError(`Could not start audio: ${error instanceof Error ? error.message : error}`);
  });

  // Reports when the browser had to fill in speech that arrived late or not at all.
  let reported = { events: 0, audible: 0 };
  const stats = setInterval(() => {
    connection.getStats().then(
      (report) => {
        report.forEach((entry: RTCInboundRtpStreamStats & Record<string, unknown>) => {
          if (entry.type !== "inbound-rtp" || entry.kind !== "audio") return;
          const events = Number(entry.concealmentEvents ?? 0);
          const audible =
            Number(entry.concealedSamples ?? 0) - Number(entry.silentConcealedSamples ?? 0);
          const ms = Math.round(((audible - reported.audible) / 48_000) * 1000);
          if (events > reported.events && ms > 0) {
            link.send({ type: "audio-gaps", events: events - reported.events, ms });
          }
          reported = { events, audible };
        });
      },
      () => undefined,
    );
  }, STATS_INTERVAL_MS);

  return {
    answered(id, sdp) {
      if (id !== callId || stopped) return;
      connection.setRemoteDescription({ type: "answer", sdp }).catch((error: unknown) => {
        options.onError(`Could not start audio: ${error instanceof Error ? error.message : error}`);
      });
    },
    stop() {
      stopped = true;
      clearInterval(stats);
      connection.close();
      options.output.srcObject = null;
    },
  };
}

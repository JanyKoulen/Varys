import OpusScript from "opusscript";
import {
  MediaStreamTrack,
  RTCPeerConnection,
  type RTCRtpTransceiver,
  RtpHeader,
  RtpPacket,
  useOPUS,
} from "werift";
import {
  type AudioPeer,
  CALL_SAMPLE_RATE,
  type CallAudio,
  FRAME_SAMPLES,
} from "../sensors/call-audio.js";

/** Plenty for speech and chimes in one channel. */
const OPUS_BITRATE = 64_000;
const FRAME_MS = 20;
/** The pacer wakes this often and sends every frame that is due. */
const TICK_MS = 10;
/** Further behind than this (a stalled event loop), the pacer skips ahead instead of bursting. */
const MAX_CATCH_UP_FRAMES = 10;
/** Lost microphone packets are filled with silence, up to this many in a row. */
const MAX_FILLED_FRAMES = 5;
/** Host candidates on a home network gather almost at once. */
const GATHER_TIMEOUT_MS = 3000;
const CONNECT_TIMEOUT_MS = 15_000;

export interface CallAnswerer {
  /** Answers a browser's offer; the peer starts carrying audio once it connects. */
  answer(offerSdp: string): Promise<{ sdp: string; peer: AudioPeer }>;
}

function bytesOf(samples: Int16Array): Buffer {
  return Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
}

function samplesOf(bytes: Buffer): Int16Array {
  // Decoded audio may sit in the codec's own memory; copy it out.
  const copy = new Uint8Array(bytes);
  return new Int16Array(copy.buffer, 0, Math.floor(copy.byteLength / 2));
}

async function gathered(connection: RTCPeerConnection): Promise<void> {
  if (connection.iceGatheringState === "complete") return;
  await Promise.race([
    connection.iceGatheringStateChange.watch((state) => state === "complete"),
    new Promise((resolve) => setTimeout(resolve, GATHER_TIMEOUT_MS)),
  ]);
}

/**
 * Carries a device's microphone and Varys's speech as Opus over WebRTC, in pure TypeScript.
 * Browsers cancel echo, smooth jitter and hide lost packets on peer connection audio, which
 * a plain WebSocket stream doesn't get.
 */
export function createWebRtcCalls(): CallAnswerer {
  return {
    async answer(offerSdp) {
      // Phones call from the same network, so Varys offers only its own addresses. As an ICE lite
      // peer it gathers no others, and with werift's built-in STUN server turned off it doesn't
      // even look one up: werift falls back to a public one when no servers are listed.
      const connection = new RTCPeerConnection({
        codecs: { audio: [useOPUS()] },
        iceServers: [],
        iceUseDefaultStunServer: false,
        iceLite: true,
      });
      const outgoing = new MediaStreamTrack({ kind: "audio" });
      let receive: (rtp: RtpPacket) => void = () => {};
      connection.onTrack.subscribe((track) => {
        track.onReceiveRtp.subscribe((rtp) => receive(rtp));
      });
      let transceiver: RTCRtpTransceiver | undefined;
      try {
        await connection.setRemoteDescription({ type: "offer", sdp: offerSdp });
        transceiver = connection.getTransceivers().find((entry) => entry.kind === "audio");
        if (transceiver === undefined) throw new Error("The call offer has no audio");
        await transceiver.sender.replaceTrack(outgoing);
        transceiver.setDirection("sendrecv");
        await connection.setLocalDescription(await connection.createAnswer());
        await gathered(connection);
      } catch (error) {
        await connection.close();
        throw error;
      }
      const sdp = connection.localDescription?.sdp;
      if (sdp === undefined) {
        await connection.close();
        throw new Error("Could not answer the call");
      }

      const closeHandlers = new Set<() => void>();
      let closed = false;
      let pacer: ReturnType<typeof setInterval> | undefined;
      let encoder: OpusScript | undefined;
      let decoder: OpusScript | undefined;
      let connectTimer: ReturnType<typeof setTimeout> | undefined;

      const close = () => {
        if (closed) return;
        closed = true;
        clearInterval(pacer);
        clearTimeout(connectTimer);
        receive = () => {};
        encoder?.delete();
        decoder?.delete();
        void connection.close();
        for (const handler of closeHandlers) handler();
      };

      const sendFrom = (audio: CallAudio) => {
        encoder = new OpusScript(CALL_SAMPLE_RATE, 1, OpusScript.Application.AUDIO);
        encoder.setBitrate(OPUS_BITRATE);
        const startedAt = performance.now();
        let slot = 0;
        let sequenceNumber = Math.floor(Math.random() * 0x10000);
        pacer = setInterval(() => {
          const due = Math.floor((performance.now() - startedAt) / FRAME_MS);
          if (due - slot > MAX_CATCH_UP_FRAMES) slot = due - 1;
          while (slot < due && !closed) {
            const payload = encoder?.encode(bytesOf(audio.nextFrame()), FRAME_SAMPLES);
            if (payload === undefined) return;
            const header = new RtpHeader({
              sequenceNumber,
              timestamp: (slot * FRAME_SAMPLES) >>> 0,
              marker: slot === 0,
            });
            outgoing.writeRtp(new RtpPacket(header, payload));
            sequenceNumber = (sequenceNumber + 1) & 0xffff;
            slot += 1;
          }
        }, TICK_MS);
      };

      const hearInto = (audio: CallAudio) => {
        decoder = new OpusScript(CALL_SAMPLE_RATE, 1);
        let last: number | undefined;
        receive = (rtp) => {
          const sequence = rtp.header.sequenceNumber;
          const ahead = last === undefined ? 1 : (sequence - last) & 0xffff;
          // A repeat, or a packet that arrived after later ones: too late to use.
          if (ahead === 0 || ahead > 0x8000) return;
          last = sequence;
          for (let missing = Math.min(ahead - 1, MAX_FILLED_FRAMES); missing > 0; missing--) {
            audio.heard(new Int16Array(FRAME_SAMPLES));
          }
          let decoded: Int16Array;
          try {
            decoded = samplesOf(decoder?.decode(rtp.payload) ?? Buffer.alloc(0));
          } catch {
            return;
          }
          if (decoded.length > 0) audio.heard(decoded);
        };
      };

      const peer: AudioPeer = {
        start(audio) {
          if (closed) return;
          hearInto(audio);
          const begin = () => {
            clearTimeout(connectTimer);
            if (pacer === undefined) sendFrom(audio);
          };
          connectTimer = setTimeout(close, CONNECT_TIMEOUT_MS);
          if (connection.connectionState === "connected") begin();
          connection.connectionStateChange.subscribe((state) => {
            if (state === "connected") begin();
            if (state === "failed" || state === "closed") close();
          });
        },
        onClose(handler) {
          closeHandlers.add(handler);
        },
        close,
      };
      return { sdp, peer };
    },
  };
}

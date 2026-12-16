import OpusScript from "opusscript";
import { MediaStreamTrack, RTCPeerConnection, RtpHeader, RtpPacket, useOPUS } from "werift";

const frameSamples = 960;

/**
 * The browser side of a device's audio call, played by werift: it offers a call, plays
 * nothing but keeps what Varys sends (decoded, 48 kHz), and can talk into its microphone.
 */
export async function dialVarys(exchange: (offer: string) => Promise<string>) {
  // No STUN server, as on the phone's own network: the test then reaches nothing outside.
  const connection = new RTCPeerConnection({
    codecs: { audio: [useOPUS()] },
    iceServers: [],
    iceUseDefaultStunServer: false,
  });
  const microphone = new MediaStreamTrack({ kind: "audio" });
  connection.addTransceiver(microphone, { direction: "sendrecv" });
  const decoder = new OpusScript(48_000, 1);
  const encoder = new OpusScript(48_000, 1, OpusScript.Application.VOIP);
  const heard: number[] = [];
  connection.onTrack.subscribe((track) => {
    track.onReceiveRtp.subscribe((rtp) => {
      const pcm = new Uint8Array(decoder.decode(rtp.payload));
      heard.push(...new Int16Array(pcm.buffer, 0, pcm.byteLength / 2));
    });
  });
  await connection.setLocalDescription(await connection.createOffer());
  if (connection.iceGatheringState !== "complete") {
    await connection.iceGatheringStateChange.watch((state) => state === "complete");
  }
  const answer = await exchange(connection.localDescription?.sdp ?? "");
  await connection.setRemoteDescription({ type: "answer", sdp: answer });
  if (connection.connectionState !== "connected") {
    await connection.connectionStateChange.watch((state) => state === "connected");
  }

  let sequenceNumber = 0;
  return {
    /** Everything Varys has sent so far, decoded. */
    heard,
    /** Says `samples` (48 kHz) into the microphone, in real time. */
    async say(samples: Int16Array) {
      for (let start = 0; start < samples.length; start += frameSamples) {
        const frame = new Int16Array(frameSamples);
        frame.set(samples.subarray(start, start + frameSamples));
        const payload = encoder.encode(Buffer.from(frame.buffer), frameSamples);
        const header = new RtpHeader({ sequenceNumber, timestamp: sequenceNumber * frameSamples });
        microphone.writeRtp(new RtpPacket(header, payload));
        sequenceNumber += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
    async hangUp() {
      await connection.close();
      decoder.delete();
      encoder.delete();
    },
  };
}

export function sine(frequency: number, ms: number, sampleRate: number, amplitude = 8000) {
  return Int16Array.from({ length: (sampleRate * ms) / 1000 }, (_, i) =>
    Math.round(Math.sin((2 * Math.PI * frequency * i) / sampleRate) * amplitude),
  );
}

export function peak(samples: ArrayLike<number>): number {
  let max = 0;
  for (const sample of Array.from(samples)) max = Math.max(max, Math.abs(sample));
  return max;
}

import { MIC_SAMPLE_RATE } from "../binary";
import { createDownsampler } from "../resample";

// Runs on the audio thread and hands each 128-sample block to the page. Loaded from a blob
// because the build bundles one script per page.
const TAP_PROCESSOR = `
class VarysTap extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel) this.port.postMessage(channel.slice(0));
    return true;
  }
}
registerProcessor("varys-tap", VarysTap);
`;

/** A processor name can only be registered once per context, so load the module once. */
const loaded = new WeakMap<AudioContext, Promise<void>>();

function loadTap(context: AudioContext): Promise<void> {
  let loading = loaded.get(context);
  if (loading === undefined) {
    const url = URL.createObjectURL(new Blob([TAP_PROCESSOR], { type: "text/javascript" }));
    loading = context.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url));
    loading.catch(() => loaded.delete(context));
    loaded.set(context, loading);
  }
  return loading;
}

/** Samples per message: 100 ms at 16 kHz. */
const SEND_SAMPLES = MIC_SAMPLE_RATE / 10;

/** Streams the microphone as PCM16 mono 16 kHz in 100 ms pieces. Returns a stop function. */
export async function captureMicrophone(
  context: AudioContext,
  stream: MediaStream,
  onSamples: (samples: Int16Array) => void,
): Promise<() => void> {
  await loadTap(context);
  const source = context.createMediaStreamSource(stream);
  const tap = new AudioWorkletNode(context, "varys-tap");
  // Some browsers only run nodes that lead to the destination; keep it silent.
  const mute = context.createGain();
  mute.gain.value = 0;
  source.connect(tap).connect(mute).connect(context.destination);

  const downsample = createDownsampler(context.sampleRate, MIC_SAMPLE_RATE);
  let pending: Int16Array[] = [];
  let pendingLength = 0;
  tap.port.onmessage = (event: MessageEvent<unknown>) => {
    if (!(event.data instanceof Float32Array)) return;
    const samples = downsample(event.data);
    pending.push(samples);
    pendingLength += samples.length;
    if (pendingLength < SEND_SAMPLES) return;
    const joined = new Int16Array(pendingLength);
    let offset = 0;
    for (const piece of pending) {
      joined.set(piece, offset);
      offset += piece.length;
    }
    pending = [];
    pendingLength = 0;
    onSamples(joined);
  };

  return () => {
    tap.port.onmessage = null;
    source.disconnect();
    tap.disconnect();
    mute.disconnect();
  };
}

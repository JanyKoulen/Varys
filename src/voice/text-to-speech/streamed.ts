import type { AudioStream } from "../../core/index.js";
import { endWhenIdle, pcm16Chunks, SpeechStalled } from "../audio.js";

/** Speech streams without pauses this long; a longer one means the download stalled. */
const stallMs = 3000;
/**
 * The first audio of a sentence comes well within this, and so does the voice's answer to the
 * request before it: LiveKit's agents give a voice 10 s too.
 */
export const firstAudioMs = 10_000;
/**
 * Nobody speaks faster than this many characters a second, so less audio than that for the
 * text means the download stopped partway through rather than at the end.
 */
const fastestCharsPerSecond = 30;

/**
 * A cloud voice's sentence, downloaded as raw mono PCM16 and played as it arrives. A download
 * that goes quiet is ended through `download`. If less audio came than the text needs, it
 * stopped partway and fails with SpeechStalled, so a backup voice can say the sentence;
 * otherwise the connection only stayed open after the end.
 */
export function streamedSpeech(
  body: AsyncIterable<Uint8Array>,
  options: {
    sampleRate: number;
    text: string;
    /** Names the voice in the error, e.g. "OpenAI". */
    label: string;
    /** Stops the download, e.g. a RequestControl. */
    download: { abort(): void };
    signal?: AbortSignal;
  },
): AudioStream {
  let stalled = false;
  const audio = endWhenIdle(
    pcm16Chunks(body, options.sampleRate),
    stallMs,
    () => {
      stalled = true;
      options.download.abort();
    },
    firstAudioMs,
  );
  return (async function* () {
    let samples = 0;
    for await (const chunk of audio) {
      samples += chunk.samples.length;
      yield chunk;
    }
    if (!stalled || options.signal?.aborted === true) return;
    const seconds = samples / options.sampleRate;
    if (seconds < options.text.length / fastestCharsPerSecond) {
      throw new SpeechStalled(
        `${options.label} speech stopped after ${seconds.toFixed(1)}s of audio for ${options.text.length} characters`,
      );
    }
  })();
}

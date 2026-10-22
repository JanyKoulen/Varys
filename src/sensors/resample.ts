/**
 * Turns float audio at the browser's sample rate into PCM16 at `outputRate`. Each output
 * sample averages the input samples it covers, which is enough low-pass filtering for speech.
 * Keeps leftover input between calls so chunk boundaries don't click.
 */
export function createDownsampler(inputRate: number, outputRate: number) {
  if (inputRate < outputRate) throw new RangeError("Upsampling is not supported");
  const ratio = inputRate / outputRate;
  let carry = new Float32Array(0);

  return (input: Float32Array): Int16Array => {
    const samples = new Float32Array(carry.length + input.length);
    samples.set(carry);
    samples.set(input, carry.length);

    const count = Math.floor(samples.length / ratio);
    const output = new Int16Array(count);
    for (let i = 0; i < count; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(samples.length, Math.floor((i + 1) * ratio));
      let sum = 0;
      for (let j = start; j < end; j++) sum += samples[j] ?? 0;
      const value = Math.max(-1, Math.min(1, sum / Math.max(1, end - start)));
      output[i] = value < 0 ? Math.round(value * 0x8000) : Math.round(value * 0x7fff);
    }
    carry = samples.slice(Math.floor(count * ratio));
    return output;
  };
}

/**
 * Changes the rate of one channel of float audio that arrives in pieces, as one continuous
 * stream: it keeps its place and the last sample between calls, so the pieces join without a
 * step in the wave. Converting each piece on its own is what makes a stream of short pieces
 * tick ("zip zip") where they meet. Linear interpolation, which is fine for speech.
 */
export function createResampler(inputRate: number, outputRate: number) {
  const step = inputRate / outputRate;
  /** The last sample of the previous piece, at position 0 of the next. */
  let previous = 0;
  /** Where the next output sample falls, counted from `previous`. */
  let position = 1;

  return (input: Float32Array): Float32Array<ArrayBuffer> => {
    if (inputRate === outputRate) return Float32Array.from(input);
    const length = input.length;
    const count = Math.max(0, Math.ceil((length - position) / step));
    const output = new Float32Array(count);
    const at = (index: number) => (index === 0 ? previous : (input[index - 1] ?? 0));
    for (let i = 0; i < count; i++) {
      const where = position + i * step;
      const index = Math.floor(where);
      const fraction = where - index;
      output[i] = at(index) * (1 - fraction) + at(Math.min(index + 1, length)) * fraction;
    }
    position += count * step - length;
    if (length > 0) previous = input[length - 1] ?? 0;
    return output;
  };
}

export function pcm16ToFloat(samples: Int16Array, channels: number): Float32Array<ArrayBuffer>[] {
  const frames = Math.floor(samples.length / channels);
  const output = Array.from({ length: channels }, () => new Float32Array(frames));
  for (let frame = 0; frame < frames; frame++) {
    for (let channel = 0; channel < channels; channel++) {
      const value = samples[frame * channels + channel] ?? 0;
      const target = output[channel];
      if (target !== undefined) target[frame] = value / (value < 0 ? 0x8000 : 0x7fff);
    }
  }
  return output;
}

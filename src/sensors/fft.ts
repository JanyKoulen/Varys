/**
 * A fast Fourier transform of one fixed size, a power of two, worked in place on separate real
 * and imaginary parts. `forward` gives X[k] = sum of x[n]·e^(-2πikn/N); `inverse` undoes it.
 */
export interface Fft {
  readonly size: number;
  forward(real: Float64Array, imaginary: Float64Array): void;
  inverse(real: Float64Array, imaginary: Float64Array): void;
}

export function createFft(size: number): Fft {
  const levels = Math.round(Math.log2(size));
  if (size < 2 || 2 ** levels !== size) throw new RangeError(`${size} is not a power of two`);
  const cos = new Float64Array(size / 2);
  const sin = new Float64Array(size / 2);
  for (let i = 0; i < size / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / size);
    sin[i] = Math.sin((2 * Math.PI * i) / size);
  }
  const reversed = new Uint32Array(size);
  for (let i = 0; i < size; i++) {
    let r = 0;
    for (let bit = 0; bit < levels; bit++) r = (r << 1) | ((i >> bit) & 1);
    reversed[i] = r;
  }

  const transform = (real: Float64Array, imaginary: Float64Array, sign: number) => {
    for (let i = 0; i < size; i++) {
      const j = reversed[i] as number;
      if (j <= i) continue;
      const r = real[i] as number;
      real[i] = real[j] as number;
      real[j] = r;
      const m = imaginary[i] as number;
      imaginary[i] = imaginary[j] as number;
      imaginary[j] = m;
    }
    for (let half = 1; half < size; half *= 2) {
      const step = size / (2 * half);
      for (let start = 0; start < size; start += 2 * half) {
        for (let k = 0; k < half; k++) {
          const c = cos[k * step] as number;
          const s = sign * (sin[k * step] as number);
          const a = start + k;
          const b = a + half;
          const br = real[b] as number;
          const bi = imaginary[b] as number;
          const tr = br * c - bi * s;
          const ti = br * s + bi * c;
          const ar = real[a] as number;
          const ai = imaginary[a] as number;
          real[b] = ar - tr;
          imaginary[b] = ai - ti;
          real[a] = ar + tr;
          imaginary[a] = ai + ti;
        }
      }
    }
  };

  return {
    size,
    forward: (real, imaginary) => transform(real, imaginary, -1),
    inverse(real, imaginary) {
      transform(real, imaginary, 1);
      for (let i = 0; i < size; i++) {
        real[i] = (real[i] as number) / size;
        imaginary[i] = (imaginary[i] as number) / size;
      }
    },
  };
}

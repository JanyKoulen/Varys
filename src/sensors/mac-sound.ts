import { createFft } from "./fft.js";

// The Mac's own microphone hears what the Mac plays: music, a video, a call. The Mac's echo
// cancelling takes out Varys's own voice, but nothing else, so the words of a song could end up
// in a request and a doorbell in a video could ring for real. The Mac helper also hands over
// what the Mac sends to its speakers, sample for sample with what the microphone heard. This
// takes that sound back out: it finds how late the Mac's sound reaches the microphone and how
// loud, frequency by frequency, and turns down whatever the microphone hears that the Mac
// itself just played. The user's voice, which the Mac didn't play, stays. With headphones on,
// the microphone never hears the Mac, so nothing is found and nothing is turned down.

const SAMPLE_RATE = 48_000;
/** It works on 20 ms of audio at a time, 10 ms apart; 10 ms is also how much it holds back. */
const FRAME = 960;
const HOP = 480;
const FFT_SIZE = 1024;
const BINS = FFT_SIZE / 2 + 1;
/** The Mac's sound reaches the microphone at most this many steps late: 600 ms, for Bluetooth. */
const MAX_DELAY_STEPS = 60;
/** Quieter than this, in dB below full scale, the Mac counts as playing nothing. */
const PLAYING_DB = -70;

/** The delay is found in this many bands, up to 8 kHz. */
const BAND_COUNT = 24;
const BAND_TOP_HZ = 8000;
/** How fast each band's usual loudness follows: about half a second. */
const BAND_MEAN_RATE = 0.02;
/** A band counts at most this far, in dB, above or below its usual loudness. */
const BAND_SWING_DB = 20;
/** How long the delay search remembers: about three seconds of the Mac playing. */
const DELAY_MEMORY = 0.997;
/** The Mac has to play this many steps before a delay is trusted. */
const DELAY_MIN_STEPS = 100;
/** How alike the microphone's ups and downs and the Mac's have to be to be the same sound. */
const FOUND_ALIKE = 0.35;
/** Another delay has to be this much more alike to replace the one in use. */
const SWITCH_MARGIN = 0.05;

/** The room's echo of the Mac's sound keeps this share of its power from one step to the next. */
const LINGER = 0.5;
/** Takes out this much more than it expects (6 dB), as the echo varies from moment to moment. */
const OVERSHOOT = 4;
/** Turns any frequency down by at most this much: 30 dB. */
const FLOOR = 0.03;
/** How much of the last step's powers carries into this one's, so a moment's spike counts less. */
const SMOOTHING = 0.7;
/** How fast the loudness of the Mac's sound in the microphone follows changes, in dB per step:
 * overall, as when the volume changes, and for each frequency, which the room shapes. */
const LEVEL_RATE = 0.05;
const SHAPE_RATE = 0.01;
/** For the first steps after it is found, both follow faster. */
const START_STEPS = 100;
const START_LEVEL_RATE = 0.2;
const START_SHAPE_RATE = 0.05;
/** A step's difference counts at most this much, in dB, so a word spoken over music moves little. */
const MAX_CHANGE_DB = 6;
/** The loudness stays in this range, in dB, whatever the microphone does. */
const LOUDNESS_RANGE_DB = [-80, 40] as const;

export interface MacSoundRemover {
  /**
   * Takes 48 kHz audio the microphone heard and what the Mac played at the same moments, as
   * many samples of each, and returns the microphone's audio without the Mac's sound. Until
   * the Mac first plays something it hands the audio straight back; from then on it holds the
   * latest 10 ms back, so a call can return less than it was given.
   */
  remove(heard: Int16Array, played: Int16Array): Int16Array;
  /** How late the Mac's sound reaches the microphone, in ms, once it was found there. */
  delayMs(): number | undefined;
  /**
   * For how many seconds, since the last call, the Mac played sound that was found in the
   * microphone and taken out, and how much quieter the microphone was for it, in dB.
   */
  takeReport(): { seconds: number; quieterDb?: number };
}

const ROOT_HANN = Float64Array.from({ length: FRAME }, (_, n) =>
  Math.sqrt(0.5 - 0.5 * Math.cos((2 * Math.PI * n) / FRAME)),
);

/** Where each band starts, in bins, and one past where the last one ends. */
const BAND_EDGES = (() => {
  const low = 2;
  const high = Math.round((BAND_TOP_HZ / SAMPLE_RATE) * FFT_SIZE) + 1;
  const edges = [low];
  for (let band = 1; band <= BAND_COUNT; band++) {
    const edge = Math.round(low * (high / low) ** (band / BAND_COUNT));
    edges.push(Math.max(edge, (edges.at(-1) ?? low) + 1));
  }
  return edges;
})();

function dbOf(power: number): number {
  return 10 * Math.log10(power + 1e-20);
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

export function createMacSoundRemover(): MacSoundRemover {
  const fft = createFft(FFT_SIZE);
  const real = new Float64Array(FFT_SIZE);
  const imaginary = new Float64Array(FFT_SIZE);
  const playingPower = 10 ** (PLAYING_DB / 10);

  let removing = false;
  /** The first step after switching on finishes audio that was already handed back. */
  let dropNext = false;
  const heardFrame = new Float64Array(FRAME);
  const playedFrame = new Float64Array(FRAME);
  /** Audio not yet worked on, short of a step. */
  const heardWaiting = new Float64Array(HOP);
  const playedWaiting = new Float64Array(HOP);
  let waiting = 0;
  const overlap = new Float64Array(FRAME);

  // This step's spectrum of what the microphone heard, and the powers of what the Mac played
  // in recent steps.
  const heardReal = new Float64Array(BINS);
  const heardImaginary = new Float64Array(BINS);
  const heardPower = new Float64Array(BINS);
  const playedPowers = Array.from({ length: MAX_DELAY_STEPS + 2 }, () => new Float64Array(BINS));
  let step = 0;

  // Finding the delay: each band's loudness against its usual, and how alike the microphone's
  // ups and downs are to the Mac's at each delay.
  const heardBands = new Float64Array(BAND_COUNT);
  const playedBands = Array.from(
    { length: MAX_DELAY_STEPS + 1 },
    () => new Float64Array(BAND_COUNT),
  );
  const heardUsual = new Float64Array(BAND_COUNT);
  const playedUsual = new Float64Array(BAND_COUNT);
  let usualSet = false;
  const together = new Float64Array(MAX_DELAY_STEPS + 1);
  const playedSquares = new Float64Array(MAX_DELAY_STEPS + 1);
  let heardSquares = 0;
  let playingSteps = 0;
  let delay: number | undefined;

  // Taking it out: the Mac's sound as it lingers in the room, how loud it is in the microphone
  // for each frequency (in dB), and the powers smoothed over a few steps.
  const lingering = new Float64Array(BINS);
  const loudness = new Float64Array(BINS);
  let loudnessSet = false;
  let learnedSteps = 0;
  const differences = new Float64Array(BINS);
  const smoothHeard = new Float64Array(BINS);
  const smoothEcho = new Float64Array(BINS);
  const gains = new Float64Array(BINS);

  // For the report.
  let removingSteps = 0;
  let powerIn = 0;
  let powerOut = 0;

  const alike = (lag: number) =>
    (together[lag] as number) / Math.sqrt((playedSquares[lag] as number) * heardSquares + 1e-20);

  /** Follows how alike the microphone is to the Mac's sound at each delay, and picks one. */
  const findDelay = (playing: boolean) => {
    const played = playedBands[step % playedBands.length] as Float64Array;
    const playedPower = playedPowers[step % playedPowers.length] as Float64Array;
    for (let band = 0; band < BAND_COUNT; band++) {
      const from = BAND_EDGES[band] as number;
      const to = BAND_EDGES[band + 1] as number;
      let heard = 0;
      let mac = 0;
      for (let bin = from; bin < to; bin++) {
        heard += heardPower[bin] as number;
        mac += playedPower[bin] as number;
      }
      // Silence counts as about 90 dB down, not as minus infinity.
      const quiet = (to - from) * 1e-9 * FFT_SIZE;
      heardBands[band] = dbOf(heard + quiet);
      played[band] = dbOf(mac + quiet);
    }
    if (!usualSet) {
      heardUsual.set(heardBands);
      playedUsual.set(played);
      usualSet = true;
    }
    for (let band = 0; band < BAND_COUNT; band++) {
      const heard = heardBands[band] as number;
      const mac = played[band] as number;
      const heardWas = heardUsual[band] as number;
      const macWas = playedUsual[band] as number;
      heardUsual[band] = heardWas + BAND_MEAN_RATE * (heard - heardWas);
      playedUsual[band] = macWas + BAND_MEAN_RATE * (mac - macWas);
      heardBands[band] = clamp(heard - heardWas, -BAND_SWING_DB, BAND_SWING_DB);
      played[band] = clamp(mac - macWas, -BAND_SWING_DB, BAND_SWING_DB);
    }
    if (!playing) return;
    playingSteps += 1;
    let squares = 0;
    for (let band = 0; band < BAND_COUNT; band++) squares += (heardBands[band] as number) ** 2;
    heardSquares = heardSquares * DELAY_MEMORY + squares;
    const lags = Math.min(MAX_DELAY_STEPS, step);
    for (let lag = 0; lag <= lags; lag++) {
      const then = playedBands[(step - lag) % playedBands.length] as Float64Array;
      let sum = 0;
      let thenSquares = 0;
      for (let band = 0; band < BAND_COUNT; band++) {
        const value = then[band] as number;
        sum += (heardBands[band] as number) * value;
        thenSquares += value * value;
      }
      together[lag] = (together[lag] as number) * DELAY_MEMORY + sum;
      playedSquares[lag] = (playedSquares[lag] as number) * DELAY_MEMORY + thenSquares;
    }
    if (playingSteps < DELAY_MIN_STEPS) return;
    let best = 0;
    for (let lag = 1; lag <= lags; lag++) if (alike(lag) > alike(best)) best = lag;
    // Once found, the delay stays: talking over music makes everything less alike for a while,
    // and a muted speaker teaches the loudness to go quiet instead.
    if (alike(best) < FOUND_ALIKE) return;
    if (delay === undefined || alike(best) > alike(delay) + SWITCH_MARGIN) delay = best;
  };

  /**
   * Learns how loud the Mac's sound is in the microphone: overall, by the middle of how far each
   * frequency is off, and for each frequency on its own, more slowly.
   */
  const learn = () => {
    let strongest = 0;
    for (let bin = 0; bin < BINS; bin++) strongest = Math.max(strongest, lingering[bin] as number);
    const enough = Math.max(strongest * 1e-4, 1e-12);
    let count = 0;
    for (let bin = 1; bin < BINS; bin++) {
      const mac = lingering[bin] as number;
      if (mac < enough) continue;
      differences[count] = dbOf(heardPower[bin] as number) - dbOf(mac) - (loudness[bin] as number);
      count += 1;
    }
    if (count < 8) return;
    const middle = differences.subarray(0, count).sort()[Math.floor(count / 2)] as number;
    if (!loudnessSet) {
      loudness.fill(middle);
      loudnessSet = true;
      return;
    }
    const starting = learnedSteps < START_STEPS;
    const level =
      (starting ? START_LEVEL_RATE : LEVEL_RATE) * clamp(middle, -MAX_CHANGE_DB, MAX_CHANGE_DB);
    const shape = starting ? START_SHAPE_RATE : SHAPE_RATE;
    const [lowest, highest] = LOUDNESS_RANGE_DB;
    for (let bin = 0; bin < BINS; bin++) {
      const mac = lingering[bin] as number;
      let change = level;
      if (mac >= enough) {
        const difference = dbOf(heardPower[bin] as number) - dbOf(mac) - (loudness[bin] as number);
        change += shape * clamp(difference - middle, -MAX_CHANGE_DB, MAX_CHANGE_DB);
      }
      loudness[bin] = clamp((loudness[bin] as number) + change, lowest, highest);
    }
    learnedSteps += 1;
  };

  /** How far to turn each frequency down this step: 1 leaves it as it is. */
  const findGains = (playing: boolean) => {
    gains.fill(1);
    if (delay === undefined) return;
    // What the Mac played `delay` steps ago and one step later, as the delay is only known to
    // the nearest step, lingering as a room's echo does.
    const then = playedPowers[(step - delay) % playedPowers.length] as Float64Array;
    const after =
      delay > 0 ? (playedPowers[(step - delay + 1) % playedPowers.length] as Float64Array) : then;
    for (let bin = 0; bin < BINS; bin++) {
      const fresh = 0.5 * ((then[bin] as number) + (after[bin] as number));
      lingering[bin] = fresh + LINGER * (lingering[bin] as number);
    }
    if (playing) learn();
    if (!loudnessSet) return;
    for (let bin = 0; bin < BINS; bin++) {
      const echo = 10 ** ((loudness[bin] as number) / 10) * (lingering[bin] as number);
      const heard =
        SMOOTHING * (smoothHeard[bin] as number) + (1 - SMOOTHING) * (heardPower[bin] as number);
      const expected = SMOOTHING * (smoothEcho[bin] as number) + (1 - SMOOTHING) * echo;
      smoothHeard[bin] = heard;
      smoothEcho[bin] = expected;
      const left = 1 - (OVERSHOOT * expected) / (heard + 1e-20);
      gains[bin] = Math.sqrt(Math.max(FLOOR * FLOOR, left));
    }
  };

  /** Works on one 10 ms step and returns the 10 ms it finishes. */
  const work = (): Float64Array => {
    heardFrame.copyWithin(0, HOP);
    playedFrame.copyWithin(0, HOP);
    heardFrame.set(heardWaiting, FRAME - HOP);
    playedFrame.set(playedWaiting, FRAME - HOP);

    // Both spectra from one transform: the microphone as the real part, the Mac as imaginary.
    real.fill(0);
    imaginary.fill(0);
    let playedEnergy = 0;
    for (let n = 0; n < FRAME; n++) {
      const window = ROOT_HANN[n] as number;
      const mac = playedFrame[n] as number;
      real[n] = (heardFrame[n] as number) * window;
      imaginary[n] = mac * window;
      playedEnergy += mac * mac;
    }
    const playing = playedEnergy / FRAME >= playingPower;
    fft.forward(real, imaginary);
    step += 1;
    const playedPower = playedPowers[step % playedPowers.length] as Float64Array;
    let inPower = 0;
    for (let bin = 0; bin < BINS; bin++) {
      const mirror = (FFT_SIZE - bin) % FFT_SIZE;
      const a = real[bin] as number;
      const b = imaginary[bin] as number;
      const c = real[mirror] as number;
      const d = imaginary[mirror] as number;
      const heardRe = (a + c) / 2;
      const heardIm = (b - d) / 2;
      const macRe = (b + d) / 2;
      const macIm = (c - a) / 2;
      heardReal[bin] = heardRe;
      heardImaginary[bin] = heardIm;
      heardPower[bin] = heardRe * heardRe + heardIm * heardIm;
      playedPower[bin] = macRe * macRe + macIm * macIm;
      inPower += heardPower[bin] as number;
    }

    findDelay(playing);
    findGains(playing);

    // Back to sound: the microphone's spectrum, turned down where the Mac's sound is.
    let outPower = 0;
    for (let bin = 0; bin < BINS; bin++) {
      const gain = gains[bin] as number;
      const re = (heardReal[bin] as number) * gain;
      const im = (heardImaginary[bin] as number) * gain;
      outPower += re * re + im * im;
      real[bin] = re;
      imaginary[bin] = im;
    }
    for (let bin = BINS; bin < FFT_SIZE; bin++) {
      real[bin] = real[FFT_SIZE - bin] as number;
      imaginary[bin] = -(imaginary[FFT_SIZE - bin] as number);
    }
    fft.inverse(real, imaginary);
    for (let n = 0; n < FRAME; n++) {
      overlap[n] = (overlap[n] as number) + (real[n] as number) * (ROOT_HANN[n] as number);
    }
    const done = overlap.slice(0, HOP);
    overlap.copyWithin(0, HOP);
    overlap.fill(0, FRAME - HOP);

    if (playing && loudnessSet) {
      removingSteps += 1;
      powerIn += inPower;
      powerOut += outPower;
    }
    return done;
  };

  /** Keeps the latest audio in a frame, as the first step after switching on needs it. */
  const keep = (frame: Float64Array, samples: Int16Array, until: number) => {
    if (until >= FRAME) {
      for (let i = 0; i < FRAME; i++) frame[i] = (samples[until - FRAME + i] as number) / 0x8000;
      return;
    }
    frame.copyWithin(0, until);
    for (let i = 0; i < until; i++) frame[FRAME - until + i] = (samples[i] as number) / 0x8000;
  };

  const steps = (heard: Int16Array, played: Int16Array): Int16Array => {
    const finished: Float64Array[] = [];
    for (let i = 0; i < heard.length; i++) {
      heardWaiting[waiting] = (heard[i] as number) / 0x8000;
      playedWaiting[waiting] = (played[i] as number) / 0x8000;
      waiting += 1;
      if (waiting < HOP) continue;
      waiting = 0;
      const done = work();
      if (dropNext) dropNext = false;
      else finished.push(done);
    }
    const out = new Int16Array(finished.length * HOP);
    finished.forEach((samples, index) => {
      for (let i = 0; i < HOP; i++) {
        out[index * HOP + i] = clamp(Math.round((samples[i] as number) * 0x8000), -0x8000, 0x7fff);
      }
    });
    return out;
  };

  return {
    remove(heard, played) {
      if (heard.length !== played.length) {
        throw new RangeError("What the microphone heard and what the Mac played differ in length");
      }
      if (removing) return steps(heard, played);
      // Nothing to take out until the Mac plays something: the audio goes straight back.
      const sound = played.findIndex((sample) => sample !== 0);
      const until = sound < 0 ? played.length : sound;
      keep(heardFrame, heard, until);
      keep(playedFrame, played, until);
      if (sound < 0) return heard;
      removing = true;
      dropNext = true;
      const after = steps(heard.subarray(sound), played.subarray(sound));
      if (sound === 0) return after;
      // What came before the Mac's sound goes back now; the rest follows 10 ms later.
      const joined = new Int16Array(sound + after.length);
      joined.set(heard.subarray(0, sound));
      joined.set(after, sound);
      return joined;
    },
    delayMs: () => (delay === undefined ? undefined : (delay * HOP * 1000) / SAMPLE_RATE),
    takeReport() {
      const report = {
        seconds: (removingSteps * HOP) / SAMPLE_RATE,
        ...(removingSteps === 0 ? {} : { quieterDb: dbOf(powerIn) - dbOf(powerOut) }),
      };
      removingSteps = 0;
      powerIn = 0;
      powerOut = 0;
      return report;
    },
  };
}

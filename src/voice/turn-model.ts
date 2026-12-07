import { requireModel } from "../core/model-store.js";
import { loadOnnxModel, type ModelRunner } from "../core/onnx.js";
import type { Pcm16Mono16k } from "../core/providers.js";
import { errorMessage } from "../core/unknown.js";
import { logMel, melBands, melFrames } from "./log-mel.js";
import { turnModel } from "./model-catalog.js";

// Whether the user is done talking or only pausing, heard from how they sound: a voice that
// trails off on "…through the" isn't done, one that drops at the end of a sentence is. Pipecat's
// Smart Turn reads the last 8 seconds of the user's turn once they pause, as Pipecat runs it
// after a short silence. The conversation still has its timers for when it can't run.

export interface TurnModel {
  /** How sure it is, from 0 to 1, that the user has finished their turn where `audio` ends. */
  finished(audio: Pcm16Mono16k[]): Promise<number>;
}

/** A turn model from the model file, or from a runner made some other way, as tests do. */
export function createTurnModel(runner: Pick<ModelRunner, "run">): TurnModel {
  return {
    async finished(audio) {
      const length = audio.reduce((sum, piece) => sum + piece.length, 0);
      const samples = new Float32Array(length);
      let at = 0;
      for (const piece of audio) {
        for (let i = 0; i < piece.length; i += 1) samples[at + i] = (piece[i] as number) / 32768;
        at += piece.length;
      }
      const outputs = await runner.run({ data: logMel(samples), dims: [1, melBands, melFrames] });
      const [output] = Object.values(outputs);
      const sure = output?.data[0];
      if (sure === undefined) throw new Error("The turn model gave no answer");
      return sure;
    },
  };
}

export async function loadTurnModel(modelsDir: string): Promise<TurnModel> {
  const file = await requireModel(modelsDir, turnModel);
  return createTurnModel(await loadOnnxModel(file, { threads: 1 }));
}

/** Once the user has been quiet this long, the model hears whether they are done. */
export const turnPauseMs = 200;
/** As sure as this that they finished, they did. */
const finishedAt = 0.5;

export interface TurnEnd {
  /**
   * Whether the user sounds done with what they said since `since`, as heard once they paused:
   * undefined until the model has heard this pause, or if it can't.
   */
  finished(since: number): boolean | undefined;
}

export interface TurnEndParts {
  model: TurnModel;
  /** When close speech was last heard, and the microphone's audio since a moment. */
  hearing: {
    lastCloseAt(): number | undefined;
    audioSince(since: number): Pcm16Mono16k[];
  };
  now: () => number;
  trace: (line: string) => void;
}

/**
 * Asks the model about each pause of the user's once, the first time it is asked after the
 * pause has lasted `turnPauseMs`, and keeps its answer until they talk again.
 */
export function createTurnEnd(parts: TurnEndParts): TurnEnd {
  const { model, hearing, now, trace } = parts;
  /** The pause last heard, by when the speech before it ended, and what the model made of it. */
  let pause: { after: number; finished: boolean | undefined } | undefined;
  return {
    finished(since) {
      const after = hearing.lastCloseAt();
      if (after === undefined) return undefined;
      if (pause?.after === after) return pause.finished;
      if (now() - after < turnPauseMs) return undefined;
      const heard = { after, finished: undefined as boolean | undefined };
      pause = heard;
      const audio = hearing.audioSince(since);
      if (audio.length === 0) return undefined;
      const started = now();
      model.finished(audio).then(
        (sure) => {
          heard.finished = sure >= finishedAt;
          const verdict = heard.finished ? "sounds done" : "sounds like more is coming";
          trace(`${verdict} (${Math.round(sure * 100)}%, heard in ${now() - started} ms)`);
        },
        (error: unknown) => trace(`couldn't hear whether you were done: ${errorMessage(error)}`),
      );
      return undefined;
    },
  };
}

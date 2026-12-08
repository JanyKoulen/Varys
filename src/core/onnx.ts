import type { InferenceSession } from "onnxruntime-node";

export interface FloatTensor {
  data: Float32Array;
  dims: readonly number[];
}

/** One loaded model with a single float input. Kept small so tests can supply a fake. */
export interface ModelRunner {
  run(input: FloatTensor): Promise<Record<string, FloatTensor>>;
  close(): Promise<void>;
}

export interface OnnxOptions {
  /** Threads used inside one inference; keep low so always-on detection stays light. */
  threads?: number;
}

/** How a model's session is set up: on the CPU, light enough to stay on all day. */
export function onnxSessionOptions(options: OnnxOptions = {}): InferenceSession.SessionOptions {
  return {
    executionProviders: ["cpu"],
    intraOpNumThreads: options.threads ?? 2,
    interOpNumThreads: 1,
    graphOptimizationLevel: "all",
    // Errors only: some exported models make the runtime warn at length about harmless things.
    logSeverityLevel: 3,
    // A model run now and then, like the person check a few times a second, gains nothing
    // from threads that keep spinning after each step waiting for more: they burn about a
    // fifth of its CPU time for the same speed. They sleep instead.
    extra: { session: { intra_op: { allow_spinning: "0" } } },
  };
}

export async function loadOnnxModel(
  model: string | Uint8Array,
  options: OnnxOptions = {},
): Promise<ModelRunner> {
  // Loaded lazily so importing a module that may run a model never pulls in the native runtime.
  const ort = await import("onnxruntime-node");
  const sessionOptions = onnxSessionOptions(options);
  const session =
    typeof model === "string"
      ? await ort.InferenceSession.create(model, sessionOptions)
      : await ort.InferenceSession.create(model, sessionOptions);
  const [inputName] = session.inputNames;
  if (inputName === undefined || session.inputNames.length !== 1) {
    await session.release();
    throw new Error(`Expected a model with one input, got ${session.inputNames.length}`);
  }

  return {
    async run(input) {
      const feeds = { [inputName]: new ort.Tensor("float32", input.data, input.dims) };
      const results = await session.run(feeds);
      const outputs: Record<string, FloatTensor> = {};
      for (const [name, tensor] of Object.entries(results)) {
        if (tensor.type !== "float32" || !(tensor.data instanceof Float32Array)) {
          throw new Error(`Model output ${name} is ${tensor.type}, expected float32`);
        }
        outputs[name] = { data: tensor.data, dims: tensor.dims };
      }
      return outputs;
    },
    close: () => session.release(),
  };
}

import { parentPort, workerData } from "node:worker_threads";
import { loadOnnxModel } from "../core/onnx.js";
import { type DetectorPort, serveDetector } from "./detector-host.js";

// The thread the person check runs in; see detector-host.ts.
const { model, threads, faces } = workerData as {
  model: string;
  threads: number;
  /** The face models' files, when Varys should tell who is in view. */
  faces?: { detector: string; embedder: string };
};
if (parentPort !== null) {
  serveDetector(
    parentPort as unknown as DetectorPort,
    () => loadOnnxModel(model, { threads }),
    faces === undefined
      ? undefined
      : async () => {
          // One thread each: the face models are small and only run with someone in view.
          const [detector, embedder] = await Promise.all([
            loadOnnxModel(faces.detector, { threads: 1 }),
            loadOnnxModel(faces.embedder, { threads: 1 }),
          ]);
          return { detector, embedder };
        },
  );
}

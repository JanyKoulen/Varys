import { parentPort, workerData } from "node:worker_threads";
import { type DetectorPort, serveDetector } from "./detector-host.js";
import { loadOnnxModel } from "./onnx.js";

// The thread the person check runs in; see detector-host.ts.
const { model, threads } = workerData as { model: string; threads: number };
if (parentPort !== null) {
  serveDetector(parentPort as unknown as DetectorPort, () => loadOnnxModel(model, { threads }));
}

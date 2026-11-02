import { decodeJpeg } from "./image.js";
import { brightness } from "./lights.js";
import type { ModelRunner } from "./onnx.js";
import { personScore, toModelInput } from "./rf-detr.js";

// The person check runs in its own thread: decoding a frame, preparing it and running the
// model take a few hundred milliseconds, and on Varys's main thread that would hold up its
// voice. These are the messages between the two.

export interface DetectorRequest {
  id: number;
  frame: Uint8Array;
}

export type DetectorMessage =
  | { ready: true }
  | { failed: string }
  | { closed: true }
  | { id: number; score: number; brightness: number }
  | { id: number; error: string };

/** The side of a message channel the detector thread answers on. */
export interface DetectorPort {
  postMessage(message: DetectorMessage): void;
  on(event: "message", handler: (message: DetectorRequest | { close: true }) => void): void;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Loads the model and answers each frame with its person score and brightness. */
export function serveDetector(port: DetectorPort, load: () => Promise<ModelRunner>): void {
  const runner = load();
  runner.then(
    () => port.postMessage({ ready: true }),
    (error) => port.postMessage({ failed: messageOf(error) }),
  );
  port.on("message", async (request) => {
    if ("close" in request) {
      try {
        await (await runner).close();
      } catch {
        // Closing is best effort; the thread ends either way.
      }
      port.postMessage({ closed: true });
      return;
    }
    try {
      const image = decodeJpeg(request.frame);
      const outputs = await (await runner).run(toModelInput(image));
      port.postMessage({
        id: request.id,
        score: personScore(outputs),
        brightness: brightness(image),
      });
    } catch (error) {
      port.postMessage({ id: request.id, error: messageOf(error) });
    }
  });
}

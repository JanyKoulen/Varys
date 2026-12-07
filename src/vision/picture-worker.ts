import { parentPort } from "node:worker_threads";
import { type PicturePort, servePictures } from "./picture-host.js";

// The thread pictures are decoded in; see pictures.ts.
if (parentPort !== null) servePictures(parentPort as unknown as PicturePort);

#!/usr/bin/env node
// Standalone entry for running the server during development, until the CLI gains `varys start`.
import { startServer } from "./start.js";

const server = await startServer();
process.stdout.write(`Console: ${server.consoleUrl}\n`);
for (const url of server.sensorUrls) process.stdout.write(`Phones:  ${url}\n`);

const stop = () => {
  server.close().then(
    () => process.exit(0),
    () => process.exit(1),
  );
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

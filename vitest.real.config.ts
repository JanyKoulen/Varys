import { defineConfig } from "vitest/config";

// `npm run test:real`: Varys's voice on the real models, downloaded once (~810 MB). Slower than
// the unit tests (a few minutes) and kept out of `npm test`; run it before a change to a voice
// library or a model lands.
export default defineConfig({
  test: {
    include: ["test/real/**/*.test.ts"],
    globalSetup: ["test/real/setup.ts"],
    expect: { requireAssertions: true },
    testTimeout: 300_000,
    // Vitest 5.0 passes the global setup's cached modules to Vite as a Buffer, and Vite 8.3.5 and
    // later crash on one when they map a stack trace, which the model downloads raise. Vitest 5.1.2
    // reads them as text; drop this line once Varys is on it.
    fsModuleCache: false,
    hookTimeout: 1_800_000,
  },
});

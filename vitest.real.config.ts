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
    hookTimeout: 1_800_000,
  },
});

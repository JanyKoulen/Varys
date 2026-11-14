import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // A test that checks nothing fails, rather than passing whatever the code does.
    expect: { requireAssertions: true },
    // `npm run coverage`: a summary here, the full report in coverage/index.html.
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text-summary", "html", "json-summary"],
    },
  },
});

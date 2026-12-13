import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // The real models' tests download ~810 MB and take minutes: `npm run test:real`.
    exclude: [...configDefaults.exclude, "test/real/**"],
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

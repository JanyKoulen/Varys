import { globSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { configDefaults, defineConfig } from "vitest/config";

const tests = "test/**/*.test.ts";
// The real models' tests download ~810 MB and take minutes: `npm run test:real`.
const real = "test/real/**";
// A file that replaces a module with `vi.mock` needs a fresh module graph, so it gets a worker
// of its own. The rest share workers between files and load Varys's modules once per worker.
const root = import.meta.dirname;
// Vitest matches these with forward slashes, which globSync on Windows doesn't give.
const mocking = globSync(tests, { cwd: root })
  .filter((file) => /\bvi\.(mock|doMock)\(/.test(readFileSync(join(root, file), "utf8")))
  .map((file) => file.split(sep).join("/"));

export default defineConfig({
  test: {
    // A test that checks nothing fails, rather than passing whatever the code does.
    expect: { requireAssertions: true },
    // A spy a test forgot to restore doesn't reach the next file in a shared worker.
    restoreMocks: true,
    projects: [
      {
        test: {
          name: "shared",
          include: [tests],
          exclude: [...configDefaults.exclude, real, ...mocking],
          isolate: false,
        },
      },
      { test: { name: "isolated", include: mocking } },
    ],
    // `npm run coverage`: a summary here, the full report in coverage/index.html.
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text-summary", "html", "json-summary"],
    },
  },
});

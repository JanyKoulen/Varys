import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { codexUpdateCommand } from "../../src/setup/codex-update.js";

describe("codexUpdateCommand", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "varys-codex-update-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** A `codex` command in bin/ that links to `target`, under the test's folder. */
  async function installed(target: string): Promise<NodeJS.ProcessEnv> {
    const file = join(root, target);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, "");
    await mkdir(join(root, "bin"), { recursive: true });
    await symlink(file, join(root, "bin", "codex"));
    return { PATH: [join(root, "empty"), join(root, "bin")].join(":") };
  }

  it.skipIf(process.platform === "win32")("updates Codex the way it was installed", async () => {
    const cases: [string, string | undefined][] = [
      ["lib/node_modules/@openai/codex/bin/codex.js", "npm install -g @openai/codex@latest"],
      [
        ".bun/install/global/node_modules/@openai/codex/bin/codex.js",
        "bun install -g @openai/codex@latest",
      ],
      ["pnpm/global/5/node_modules/@openai/codex/bin/codex.js", "pnpm add -g @openai/codex@latest"],
      ["homebrew/Caskroom/codex/0.175.0/codex-aarch64-apple-darwin", "brew upgrade --cask codex"],
      ["homebrew/Cellar/codex/0.175.0/bin/codex", "brew upgrade codex"],
      ["opt/somewhere/codex", undefined],
    ];
    for (const [target, command] of cases) {
      await rm(join(root, "bin"), { recursive: true, force: true });
      expect(await codexUpdateCommand(await installed(target), "darwin")).toBe(command);
    }
  });

  it("says nothing when no codex is on the PATH", async () => {
    expect(await codexUpdateCommand({ PATH: join(root, "none") }, "linux")).toBeUndefined();
  });
});

import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  lastingPath,
  repairAgentSettings,
  repairRecordedNode,
} from "../../src/setup/repair-paths.js";

let root: string;
/** The Node and the copy of Varys that run now, and ones an update took away. */
let node: string;
let main: string;
// Full paths on this computer: on Windows, on its drive and with backslashes.
const oldNode = resolve("/Users/ann/.nvm/versions/node/v22.14.0/bin/node");
const oldMain = resolve("/Users/ann/Varys-old/dist/cli/main.js");
/** A path as JSON and TOML write it, in quotes and with its backslashes doubled. */
const quoted = (path: string) => JSON.stringify(path);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "varys-repair-"));
  node = join(root, "node", "v24.1.0", "bin", "node");
  main = join(root, "Varys", "dist", "cli", "main.js");
  for (const file of [node, main, join(root, "Varys", "dist", "opencode", "plugin.js")]) {
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, "");
  }
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function repair(file: string, text: string, mode = 0o600) {
  await writeFile(file, text, { mode });
  const log: string[] = [];
  const changed = await repairAgentSettings({
    files: [file],
    node,
    main,
    log: (line) => log.push(line),
  });
  return { changed, log, text: await readFile(file, "utf8") };
}

describe("repairing the paths agents run Varys with", () => {
  it("points Codex's server and notify at the Node and copy that run Varys now", async () => {
    const file = join(root, "config.toml");
    const before = [
      'model = "gpt-5"',
      `notify = [`,
      `  ${quoted(oldNode)},`,
      `  ${quoted(oldMain)},`,
      `  "notify", "--source", "codex",`,
      `]`,
      "",
      "[mcp_servers.other]",
      `command = "/gone/bin/node"`,
      `args = ["/gone/server.js"]`,
      "",
      "[mcp_servers.varys]",
      `command = ${quoted(oldNode)}`,
      `args = [${quoted(oldMain)}, "mcp", "--tool-timeout", "660"]`,
      "tool_timeout_sec = 660",
      "",
    ].join("\n");
    const { changed, log, text } = await repair(file, before, 0o644);
    expect(changed).toEqual([file]);
    expect(text).toBe(
      before.replaceAll(quoted(oldNode), quoted(node)).replaceAll(quoted(oldMain), quoted(main)),
    );
    // Another server's Node, gone or not, is not Varys's to mend.
    expect(text).toContain('command = "/gone/bin/node"');
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o644);
    expect(log).toEqual([
      `${file} ran Varys with a Node that's gone (${oldNode}) and a copy of Varys that's gone (${oldMain}); it runs the one Varys runs on now`,
    ]);
  });

  it("mends hook commands in JSON, and leaves a file alone when its paths are there", async () => {
    const file = join(root, "hooks.json");
    const hook = (cli: string) => ({
      hooks: {
        Stop: [{ hooks: [{ type: "command", command: `${cli} notify --source codex` }] }],
      },
    });
    const { text } = await repair(file, JSON.stringify(hook(`${oldNode} ${oldMain}`), null, 2));
    expect(JSON.parse(text)).toEqual(hook(`${node} ${main}`));
    const again = await repair(file, text);
    expect(again.changed).toEqual([]);
    expect(again.text).toBe(text);
  });

  it("mends OpenCode's plugin file, which names Varys by its file address", async () => {
    const file = join(root, "varys.js");
    const plugin = (path: string) =>
      [
        "// Added by `varys setup`: Varys's plugin for OpenCode, from this copy of Varys.",
        `export { VarysPlugin } from ${JSON.stringify(pathToFileURL(path).href)};`,
        "",
      ].join("\n");
    const { text } = await repair(
      file,
      plugin(resolve("/Users/ann/Varys-old/dist/opencode/plugin.js")),
    );
    expect(text).toBe(plugin(join(root, "Varys", "dist", "opencode", "plugin.js")));
  });

  it("leaves another program's dist/cli/main.js alone", async () => {
    const file = join(root, "mcp.json");
    const other = {
      mcpServers: { tool: { command: oldNode, args: ["/Users/ann/tool/dist/cli/main.js"] } },
    };
    const { changed, text } = await repair(file, JSON.stringify(other, null, 2));
    expect(changed).toEqual([]);
    expect(JSON.parse(text)).toEqual(other);
  });

  it("leaves a copy of Varys that is still there, such as another checkout", async () => {
    const file = join(root, "settings.json");
    const other = join(root, "Varys-test", "dist", "cli", "main.js");
    await mkdir(join(other, ".."), { recursive: true });
    await writeFile(other, "");
    const settings = {
      mcpServers: { varys: { command: node, args: [other, "mcp"] } },
    };
    const { changed } = await repair(file, JSON.stringify(settings, null, 2));
    expect(changed).toEqual([]);
  });

  it("moves a Homebrew version's folder to the one that stays across updates", async () => {
    const brew = join(root, "homebrew");
    const cellarNode = join(brew, "Cellar", "node", "23.1.0", "bin", "node");
    await mkdir(join(cellarNode, ".."), { recursive: true });
    await writeFile(cellarNode, "");
    await mkdir(join(brew, "opt"), { recursive: true });
    await symlink(join(brew, "Cellar", "node", "23.1.0"), join(brew, "opt", "node"));
    expect(lastingPath(cellarNode)).toBe(join(brew, "opt", "node", "bin", "node"));
    expect(lastingPath(node)).toBe(node);

    const file = join(root, "settings.json");
    const settings = (command: string) => ({
      mcpServers: { varys: { command, args: [main, "mcp"] } },
    });
    const { text } = await repair(file, JSON.stringify(settings(cellarNode), null, 2));
    expect(JSON.parse(text)).toEqual(settings(join(brew, "opt", "node", "bin", "node")));
  });

  it("mends the Node kept for the plugin's command once it is gone", async () => {
    const file = join(root, "node-path");
    await writeFile(file, `${oldNode}\n`);
    expect(await repairRecordedNode(file, node)).toBe(true);
    expect(await readFile(file, "utf8")).toBe(`${node}\n`);
    expect(await repairRecordedNode(file, "/another/node")).toBe(false);
    expect(await repairRecordedNode(join(root, "none"), node)).toBe(false);
  });
});

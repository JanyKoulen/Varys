import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { errorMessage } from "../../core/unknown.js";
import { type CheckLine, checkAdapter } from "../../sensors/adapter-check.js";
import { type Adapter, adapterFolders, findAdapter, listAdapters } from "../../sensors/adapters.js";
import type { Command, CommandContext } from "../command.js";
import { settingsOf } from "./devices.js";

// Lists the adapters a device can join Varys through, and tries one out before a device uses it:
// whoever writes or sets one up, person or agent, sees what Varys makes of it, then adds it with
// `varys devices add adapter`.

const usage = [
  "Usage: varys adapters                       the adapters devices can join through",
  "       varys adapters check <name or folder> [--seconds 15] [--<setting> <value> …]",
  "What an adapter is: docs/devices.md in the Varys folder, under Adapters.",
].join("\n");

const DEFAULT_SECONDS = 15;
const marks: Record<CheckLine["level"], string> = { ok: "✓", warn: "!", fail: "✗" };

/** A value as one word on a command line. */
function shown(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return /^[\w.:/@+-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;
}

async function list({ output, paths }: CommandContext): Promise<number> {
  const [own] = adapterFolders(paths.home);
  const { adapters, problems } = await listAdapters(adapterFolders(paths.home));
  if (adapters.length === 0) output.out("There are no adapters.");
  for (const { manifest, folder } of adapters) {
    const whose = own !== undefined && folder.startsWith(own) ? "yours" : "comes with Varys";
    const brings = manifest.offers === undefined ? "" : `, brings ${manifest.offers.join(", ")}`;
    output.out(`${manifest.name} ${manifest.version} (${whose}${brings}): ${manifest.about}`);
    for (const [key, about] of Object.entries(manifest.settings ?? {})) {
      const marked = [about.secret && "secret", about.required && "required"].filter(Boolean);
      const extra = marked.length > 0 ? ` (${marked.join(", ")})` : "";
      const fallback = about.default === undefined ? "" : ` Unset: ${shown(about.default)}.`;
      output.out(`  --${key}${extra}: ${about.about}${fallback}`);
    }
  }
  for (const problem of problems) output.err(`Can't read an adapter: ${problem}`);
  output.out(
    "Try one: varys adapters check <name> --<setting> <value> …. Yours go in ~/.varys/adapters/<name>.",
  );
  return problems.length > 0 ? 1 : 0;
}

async function check(args: string[], { output, paths }: CommandContext): Promise<number> {
  const [name, ...rest] = args;
  // Its own option comes out first; every other one is a setting.
  const at = rest.indexOf("--seconds");
  const seconds = at === -1 ? DEFAULT_SECONDS : Number(rest[at + 1]);
  const settings = settingsOf(at === -1 ? rest : rest.toSpliced(at, 2));
  if (name === undefined || name.startsWith("--") || settings === undefined) {
    output.err(usage);
    return 2;
  }
  if (!(seconds > 0 && seconds <= 600)) {
    output.err("--seconds is a number of seconds, up to 600.");
    return 2;
  }
  let adapter: Adapter;
  try {
    adapter = await findAdapter(name, adapterFolders(paths.home));
  } catch (error) {
    output.err(errorMessage(error));
    return 1;
  }
  await mkdir(paths.home, { recursive: true });
  output.out(`Running ${adapter.manifest.name} for ${seconds} s, as Varys would.`);
  const report = await checkAdapter(adapter, {
    settings,
    seconds,
    picturePath: join(paths.home, "adapter-check.jpg"),
  });
  for (const line of report.lines) output.out(`${marks[line.level]} ${line.text}`);
  if (!report.ok) {
    output.out("Fix what failed, then check it again.");
    return 1;
  }
  output.out("Next:");
  if (report.picture !== undefined) {
    output.out(`  Show the user ${report.picture} and ask if that's the right view.`);
  }
  const [first] = report.events;
  if (first !== undefined) output.out(`  Ask the user whether ${first} came when they did it.`);
  const secret = (key: string) => adapter.manifest.settings?.[key]?.secret === true;
  const flags = Object.entries(settings).map(
    ([key, value]) => `--${key} ${secret(key) ? "<…>" : shown(value)}`,
  );
  const which = name === adapter.manifest.name ? name : adapter.folder;
  output.out(
    `  Add it: varys devices add adapter "<a name>" --adapter ${shown(which)} ${flags.join(" ")}`.trimEnd(),
  );
  return 0;
}

export const command: Command = {
  help: [
    {
      name: "adapters",
      args: "[check <name or folder> --<setting> <value> …]",
      summary: "List the adapters devices can join Varys through, and try one out",
      details:
        "An adapter is a small program that lets a device Varys can't reach by itself join it. `check` runs one as Varys would for a few seconds, says what it sent and what is wrong, and saves the last picture it sent, before you add it with `varys devices add adapter`.",
      options: [
        ["--seconds <n>", `How long check runs it once it says hello (${DEFAULT_SECONDS}).`],
        ["--<setting> <value>", "A setting it takes, as `varys adapters` lists them."],
      ],
      examples: [
        "varys adapters",
        "varys adapters check webhook --token <a long random key> --port 8790",
        "varys adapters check ~/code/my-adapter --seconds 30",
      ],
    },
  ],
  run: async (args, context) => {
    const [action, ...rest] = args;
    try {
      if (action === undefined) return await list(context);
      if (action === "check") return await check(rest, context);
    } catch (error) {
      context.output.err(errorMessage(error));
      return 1;
    }
    context.output.err(usage);
    return 2;
  },
};

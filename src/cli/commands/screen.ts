import { parseArgs } from "node:util";
import { defined } from "../../core/defined.js";
import { type ScreenStep, screenStepSchema } from "../../sensors/screen-control.js";
import { type Command, fail } from "../command.js";

const usage =
  "Usage: varys screen list | press <words|number> | scroll <up|down|left|right> [pages] | keys <shortcut> [--repeat <n>] | type <text> | app <name> | open <link or file> | copy <text> | wait <seconds> [--behind <app>]";

/**
 * One step from the words after `varys screen`, e.g. ["scroll", "down", "2"]; undefined if none
 * fits, as with words left over ("scroll down foo") or --repeat on anything but keys.
 */
export function screenStep(words: readonly string[], repeat?: number): ScreenStep | undefined {
  const [action = "", ...rest] = words;
  const text = rest.join(" ");
  const [first, second, ...more] = rest;
  /** A number as typed; NaN, which the schema refuses, for anything else. */
  const number = (value: string) => (/^\d+(\.\d+)?$/.test(value) ? Number(value) : Number.NaN);
  const step = (() => {
    if (repeat !== undefined && action !== "keys") return undefined;
    switch (action) {
      case "list":
        return rest.length === 0 ? { list: true } : undefined;
      case "press":
        return { press: /^\d+$/.test(text) ? Number(text) : text };
      case "scroll":
        if (more.length > 0) return undefined;
        return { scroll: first, pages: second === undefined ? undefined : number(second) };
      case "keys":
        return { keys: text, repeat };
      case "type":
        return { type: text };
      case "app":
      case "open":
      case "copy":
        return { [action]: text };
      case "wait":
        return rest.length === 1 && first !== undefined ? { wait: number(first) } : undefined;
      default:
        return undefined;
    }
  })();
  if (step === undefined) return undefined;
  const parsed = screenStepSchema.safeParse(step);
  return parsed.success ? parsed.data : undefined;
}

/** Does one move on this computer's screen, as the `screen` tool does. */
export const command: Command = {
  help: [
    {
      name: "screen",
      args: "<list|press|scroll|keys|type|app|open|copy|wait> [...]",
      summary:
        "Act on this computer's screen as agents do: list what is in the front window, press a thing by its words, scroll, press keys, type, switch apps or copy text to the clipboard",
      details:
        "Agents use the screen tool for what the user asks out loud. This tries the same moves from a terminal, one at a time.",
      options: [
        ["--repeat <n>", "With keys: press it this many times"],
        ["--behind <app>", "Do it in that app where it is, without bringing it forward"],
      ],
      examples: [
        "varys screen list",
        "varys screen press Send",
        "varys screen scroll down 2",
        "varys screen keys cmd+l",
        "varys screen press Next --behind <app>",
      ],
    },
  ],
  run: async (args, { output, client }) => {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { repeat: { type: "string" }, behind: { type: "string" } },
    });
    const repeat = values.repeat === undefined ? undefined : Number(values.repeat);
    const step = screenStep(positionals, repeat);
    if (step === undefined) {
      output.err(usage);
      return 2;
    }
    try {
      output.out(await client.screen({ steps: [step], ...defined({ behind: values.behind }) }));
      return 0;
    } catch (error) {
      return fail(output, error);
    }
  },
};

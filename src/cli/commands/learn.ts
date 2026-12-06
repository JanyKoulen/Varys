import { parseArgs } from "node:util";
import { NotRunningError } from "../../control/control-client.js";
import { personNameSchema } from "../../core/people.js";
import { errorMessage } from "../../core/unknown.js";
import {
  type LessonKind,
  lessonLines,
  lessonWaiting,
  personLessonLines,
} from "../../senses/lesson-words.js";
import type { Command } from "../command.js";

/**
 * `varys learn [voice | face]`: Varys learns the user's voice or face now, from a few seconds
 * of talking or of looking at the camera, in place of what it learned before. Without one,
 * both. With --name, the face of someone the user names; --forget forgets one. Varys must be
 * running: it has the microphone and the camera.
 */
export const command: Command = {
  help: [
    {
      name: "learn",
      args: "[voice|face] [--place <place>] [--name <name> | --forget <name>]",
      summary:
        "Learn your voice from a few sentences, or your face from a few seconds at the camera; alone, both",
      details:
        "It replaces what Varys learned before. With --name, Varys learns the face of someone you name instead, with them at the camera, so it can say when they are in view. Varys must be running.",
      options: [
        ["--place <place>", "Use this place's microphone and camera"],
        ["--name <name>", "Learn this person's face, e.g. Anna"],
        ["--forget <name>", "Forget this person's face"],
      ],
      examples: ["varys learn", "varys learn voice", "varys learn face --name Anna"],
    },
  ],
  run: async (args, { output, client }) => {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { place: { type: "string" }, name: { type: "string" }, forget: { type: "string" } },
    });
    const [what, ...rest] = positionals;
    const someone = values.name ?? values.forget;
    const kinds: LessonKind[] | undefined =
      what === undefined
        ? someone === undefined
          ? ["voice", "face"]
          : ["face"]
        : what === "voice" || what === "face"
          ? [what]
          : undefined;
    const both = values.name !== undefined && values.forget !== undefined;
    if (kinds === undefined || rest.length > 0 || both) {
      output.err(
        "Usage: varys learn [voice | face] [--place <place>] [--name <name> | --forget <name>]",
      );
      return 2;
    }
    const named = someone === undefined ? undefined : personNameSchema.safeParse(someone);
    if (named?.success === false) {
      output.err(`! ${named.error.issues[0]?.message ?? "That isn't a name."}`);
      return 2;
    }
    const name = named?.data;
    if (values.forget !== undefined) {
      try {
        const result = await client.learn({ what: "face", name, forget: true });
        output.out(`✓ ${result.text}`);
        return 0;
      } catch (error) {
        output.err(`! ${errorMessage(error)}`);
        return 1;
      }
    }
    let failed = 0;
    for (const [index, kind] of kinds.entries()) {
      if (index > 0) output.out("");
      for (const line of name === undefined ? lessonLines[kind] : personLessonLines(name)) {
        output.out(line);
      }
      let shown = "";
      try {
        const result = await client.learn({ what: kind, place: values.place, name }, (update) => {
          const line = `  ${update.note ?? (update.started ? lessonWaiting[kind] : "Getting ready…")}`;
          if (line === shown) return;
          shown = line;
          output.out(line);
        });
        if (result.learned) {
          output.out(`✓ ${result.text}`);
        } else {
          failed += 1;
          output.err(`! ${result.text}`);
        }
      } catch (error) {
        failed += 1;
        output.err(`! ${errorMessage(error)}`);
        // Varys isn't running: the other lesson can't happen either.
        if (error instanceof NotRunningError) break;
      }
    }
    return failed === 0 ? 0 : 1;
  },
};

import { parseArgs } from "node:util";
import { NotRunningError } from "../../control/control-client.js";
import { defined } from "../../core/defined.js";
import { errorMessage } from "../../core/unknown.js";
import { type LessonKind, lessonLines, lessonWaiting } from "../../senses/lesson-words.js";
import type { Command } from "../command.js";

/**
 * `varys learn [voice | face]`: Varys learns the user's voice or face now, from a few seconds
 * of talking or of looking at the camera, in place of what it learned before. Without one,
 * both. Varys must be running: it has the microphone and the camera.
 */
export const command: Command = {
  help: [
    {
      name: "learn",
      args: "[voice|face] [--place <place>]",
      summary:
        "Learn your voice from a few sentences, or your face from a few seconds at the camera; alone, both",
      details: "It replaces what Varys learned before. Varys must be running.",
      options: [["--place <place>", "Use this place's microphone and camera"]],
      examples: ["varys learn", "varys learn voice"],
    },
  ],
  run: async (args, { output, client }) => {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { place: { type: "string" } },
    });
    const [what, ...rest] = positionals;
    const kinds: LessonKind[] | undefined =
      what === undefined
        ? ["voice", "face"]
        : what === "voice" || what === "face"
          ? [what]
          : undefined;
    if (kinds === undefined || rest.length > 0) {
      output.err("Usage: varys learn [voice | face] [--place <place>]");
      return 2;
    }
    let failed = 0;
    for (const [index, kind] of kinds.entries()) {
      if (index > 0) output.out("");
      for (const line of lessonLines[kind]) output.out(line);
      let shown = "";
      try {
        const result = await client.learn(
          { what: kind, ...defined({ place: values.place }) },
          (update) => {
            const line = `  ${update.note ?? (update.started ? lessonWaiting[kind] : "Getting ready…")}`;
            if (line === shown) return;
            shown = line;
            output.out(line);
          },
        );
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

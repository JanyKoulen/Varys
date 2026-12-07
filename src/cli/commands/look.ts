import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { defined } from "../../core/defined.js";
import { removeOldPictures } from "../../vision/capture.js";
import { type Command, fail } from "../command.js";

export const command: Command = {
  help: [
    {
      name: "look",
      args: "[--photo | --sharp | --spoke]",
      summary: "Save what the camera sees now and print where the picture is",
      options: [
        ["--photo", "Take a full-quality photo into ~/Pictures/Varys"],
        ["--sharp", "A full-quality still, for small text such as a letter's"],
        ["--spoke", "The picture from when you last spoke to Varys, kept for a minute"],
        ["--device <id>", "Use this camera, or a place's"],
        ["--out <file>", "Save the picture here instead"],
      ],
      examples: ["varys look", "varys look --photo", "varys look --spoke"],
    },
  ],
  run: async (args, { output, client, paths, now }) => {
    const { values } = parseArgs({
      args,
      options: {
        device: { type: "string" },
        out: { type: "string" },
        photo: { type: "boolean" },
        sharp: { type: "boolean" },
        spoke: { type: "boolean" },
      },
    });
    try {
      if (values.photo === true) {
        // Varys saves the photo itself, where the user keeps pictures.
        const photo = await client.photo(values.device ? { deviceId: values.device } : {});
        if (photo.instead !== undefined) output.err(photo.instead);
        output.out(photo.path);
        return 0;
      }
      const { jpeg, note } = await client.look(
        defined({ deviceId: values.device || undefined, sharp: values.sharp, spoke: values.spoke }),
      );
      // What to know about the picture, e.g. that it is the live frame instead of a sharp one.
      if (note !== undefined) output.err(note);
      const time = (now ?? (() => new Date()))().getTime();
      const file = values.out ?? join(paths.frames, `look-${time}.jpg`);
      if (values.out === undefined) {
        await mkdir(paths.frames, { recursive: true, mode: 0o700 });
        // Pictures taken for an agent before are read by now: they don't pile up.
        await removeOldPictures(paths.frames, time);
      }
      await writeFile(file, jpeg, { mode: 0o600 });
      output.out(file);
      return 0;
    } catch (error) {
      return fail(output, error);
    }
  },
};

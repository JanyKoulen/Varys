import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { maxKeyFrames, maxObserveSeconds } from "../../control/control-protocol.js";
import { parseDuration } from "../../routines/duration.js";
import { removeOldPictures } from "../../vision/capture.js";
import { type Command, fail } from "../command.js";

/** Watches a place, or the screen, for a while; prints what happened and saves the key frames. */
export const command: Command = {
  help: [
    {
      name: "watch",
      args: "<duration> [--frames <n>] [--place <place> | --screen]",
      summary:
        "Watch for a while, e.g. 3m, then print what happened and save the frames that differ most",
      details: "The duration is from 5s to 10m. It prints where each frame is saved.",
      options: [
        ["--frames <n>", "How many frames to save (4)"],
        ["--place <place>", "Watch this place"],
        ["--screen", "Watch this computer's screen instead"],
        ["--out <folder>", "Save the frames here instead"],
      ],
      examples: [
        "varys watch 3m",
        "varys watch 30s --frames 2",
        "varys watch 5m --screen --frames 8",
      ],
    },
  ],
  run: async (args, { output, client, paths, now }) => {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        frames: { type: "string" },
        place: { type: "string" },
        screen: { type: "boolean" },
        out: { type: "string" },
      },
    });
    const ms = positionals.length === 1 ? parseDuration(positionals[0] ?? "") : undefined;
    const frames = values.frames === undefined ? 4 : Number(values.frames);
    const seconds = ms === undefined ? undefined : Math.round(ms / 1000);
    if (
      seconds === undefined ||
      seconds < 5 ||
      seconds > maxObserveSeconds ||
      !Number.isInteger(frames) ||
      frames < 0 ||
      frames > maxKeyFrames ||
      (values.screen === true && values.place !== undefined)
    ) {
      output.err(
        `Usage: varys watch <5s to ${maxObserveSeconds / 60}m> [--frames 0-${maxKeyFrames}] [--place <place> | --screen] [--out <folder>]`,
      );
      return 2;
    }
    try {
      const result = await client.observe({
        seconds,
        frames,
        place: values.place,
        screen: values.screen,
      });
      output.out(result.text);
      const folder = values.out ?? paths.frames;
      await mkdir(folder, { recursive: true, mode: 0o700 });
      const time = (now ?? (() => new Date()))().getTime();
      // Pictures taken for an agent before are read by now: they don't pile up.
      if (values.out === undefined) await removeOldPictures(paths.frames, time);
      for (const [index, frame] of result.frames.entries()) {
        const file = join(folder, `watch-${time}-${index + 1}.jpg`);
        await writeFile(file, Buffer.from(frame.image, "base64"), { mode: 0o600 });
        output.out(`Frame at ${frame.note}: ${file}`);
      }
      return 0;
    } catch (error) {
      return fail(output, error);
    }
  },
};

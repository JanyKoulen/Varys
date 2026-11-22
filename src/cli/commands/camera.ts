import { join } from "node:path";
import { NotRunningError } from "../../control/control-client.js";
import { errorMessage } from "../../core/unknown.js";
import { listComputerCameras } from "../../sensors/webcam.js";
import {
  computerCameras,
  turnComputerCameraOff,
  turnComputerCameraOn,
} from "../../setup/computer-camera.js";
import type { Command, CommandContext } from "../command.js";
import { lastSaid } from "./devices.js";

// This computer's own camera as Varys's eyes, from the terminal: no browser tab to keep open.

const usage = [
  "Usage: varys camera              this computer's cameras, and which one Varys looks through",
  "       varys camera on [<name>]  Varys looks through this computer's camera (part of a name will do)",
  "       varys camera off          Varys stops looking through it",
].join("\n");

async function list(context: CommandContext): Promise<number> {
  const { output, paths } = context;
  const using = await computerCameras(paths.config);
  let cameras: { name: string }[] = [];
  try {
    cameras = await listComputerCameras(join(paths.home, "bin"));
  } catch (error) {
    output.err(`Couldn't list this computer's cameras: ${errorMessage(error)}`);
  }
  output.out(
    cameras.length === 0
      ? "Found no camera on this computer."
      : `This computer's cameras: ${cameras.map((camera) => camera.name).join(", ")}.`,
  );
  const [on] = using;
  output.out(
    on === undefined
      ? "Varys doesn't look through any of them now. Turn one on: varys camera on"
      : `Varys looks through ${on.camera ?? "the default one"}, as ${on.name}. Turn it off: varys camera off`,
  );
  return 0;
}

async function on(words: string[], context: CommandContext): Promise<number> {
  const { output } = context;
  const wanted = words.join(" ").trim();
  const result = await turnComputerCameraOn(
    { paths: context.paths, client: context.client, log: (line) => output.out(line) },
    wanted === "" ? undefined : wanted,
  );
  if (!result.ok) {
    output.err(result.reason);
    return 1;
  }
  if (result.state === "on") {
    output.out(`${result.name} is on: Varys looks through it now. Turn it off: varys camera off`);
  } else if (result.state === "not running") {
    output.out(`Varys looks through ${result.name} from its next start.`);
  } else {
    const said = await lastSaid(context, result.name);
    output.out(
      said === undefined
        ? `${result.name} isn't on yet; Varys keeps trying. \`varys camera\` shows when it is.`
        : `${result.name} isn't on yet: ${said}. \`varys doctor\` says more.`,
    );
  }
  return 0;
}

async function off(context: CommandContext): Promise<number> {
  const names = await turnComputerCameraOff({ paths: context.paths, client: context.client });
  context.output.out(
    names.length === 0
      ? "Varys wasn't looking through this computer's camera."
      : `Varys stopped looking through ${names.join(" and ")}.`,
  );
  return 0;
}

export const command: Command = {
  help: [
    {
      name: "camera",
      args: "[on [<name>] | off]",
      summary:
        "Turn this computer's own camera on or off as Varys's eyes, without a browser tab; alone, lists its cameras",
      examples: ["varys camera", "varys camera on", "varys camera on iPhone", "varys camera off"],
    },
  ],
  run: async (args, context) => {
    const [action, ...rest] = args;
    try {
      if (action === undefined) return await list(context);
      if (action === "on") return await on(rest, context);
      if (action === "off" && rest.length === 0) return await off(context);
    } catch (error) {
      if (error instanceof NotRunningError) {
        context.output.err("Varys isn't running.");
        return 1;
      }
      context.output.err(errorMessage(error));
      return 1;
    }
    context.output.err(usage);
    return 2;
  },
};

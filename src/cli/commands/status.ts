import { NotRunningError } from "../../control/control-client.js";
import type { PlacesResponse } from "../../control/control-protocol.js";
import { type Command, fail } from "../command.js";
import { stateWords } from "./agents.js";

type Place = PlacesResponse["places"][number];

/** What hears, sees and speaks in a place, e.g. "hears with Mac microphone, sees nothing". */
function senses({ using }: Place): string {
  return [
    using.microphone === undefined ? "hears nothing" : `hears with ${using.microphone.name}`,
    using.camera === undefined ? "sees nothing" : `sees with ${using.camera.name}`,
    using.speaker === undefined ? "says nothing" : `speaks through ${using.speaker.name}`,
  ].join(", ");
}

/** In a few lines, whether Varys runs and what it is doing: like `git status`, for Varys. */
export const command: Command = {
  help: [
    {
      name: "status",
      summary:
        "Whether Varys is running, and what hears, sees and speaks in each place, what each open agent is doing and what Varys waits for",
    },
  ],
  run: async (_args, { output, client }) => {
    try {
      const [places, agents, watches] = await Promise.all([
        client.places(),
        client.agents(),
        client.watches(),
      ]);
      const open = agents.map((agent) =>
        agent.state === undefined ? agent.name : `${agent.name} (${stateWords[agent.state]})`,
      );
      const waits = watches.map((watch) =>
        watch.place === undefined ? watch.event : `${watch.event} in ${watch.place}`,
      );
      output.out(
        [
          "Varys is running.",
          ...places.map((place) => `  ${place.name}: ${senses(place)}`),
          `  Agents: ${open.length === 0 ? "none open" : open.join(", ")}`,
          ...(waits.length === 0 ? [] : [`  Waiting once for: ${waits.join(", ")}`]),
        ].join("\n"),
      );
      return 0;
    } catch (error) {
      if (!(error instanceof NotRunningError)) return fail(output, error);
      output.err(
        "Varys isn't running. `varys start` starts it, or `varys` alone opens the live view and starts it.",
      );
      return 1;
    }
  },
};

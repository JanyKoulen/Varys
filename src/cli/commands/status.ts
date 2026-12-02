import { NotRunningError } from "../../control/control-client.js";
import type { PlacesResponse } from "../../control/control-protocol.js";
import {
  behindWarning,
  checkoutVersion,
  staleBuildWarning,
  versionWords,
} from "../../setup/version.js";
import { type Command, fail } from "../command.js";
import { stateWords } from "./agents.js";

type Place = PlacesResponse["places"][number];

/** What hears, sees and speaks in a place, e.g. "hears with Mac microphone, sees nothing". */
function senses({ using, playing }: Place): string {
  // Why it isn't the speaker the user picked: that one plays something, such as music.
  const meanwhile = playing === undefined ? "" : ` while ${playing.name} plays something else`;
  return [
    using.microphone === undefined ? "hears nothing" : `hears with ${using.microphone.name}`,
    using.camera === undefined ? "sees nothing" : `sees with ${using.camera.name}`,
    using.speaker === undefined
      ? "says nothing"
      : `speaks through ${using.speaker.name}${meanwhile}`,
  ].join(", ");
}

/** In a few lines, whether Varys runs and what it is doing: like `git status`, for Varys. */
export const command: Command = {
  help: [
    {
      name: "status",
      summary:
        "Whether Varys is running, what hears, sees and speaks in each place, and what each open agent is doing",
      details: "It also lists what Varys waits for, and says when a newer Varys is out.",
    },
  ],
  run: async (_args, { output, client, env, version: askVersion }) => {
    try {
      // No fetch here, so status stays instant: `varys start` fetched the newest Varys.
      const [places, agents, watches, version] = await Promise.all([
        client.places(),
        client.agents(),
        client.watches(),
        (askVersion ?? (() => checkoutVersion({ env, fetch: false })))(),
      ]);
      const open = agents.map((agent) =>
        agent.state === undefined ? agent.name : `${agent.name} (${stateWords[agent.state]})`,
      );
      const behind = behindWarning(version) ?? staleBuildWarning(version);
      const waits = watches.map((watch) =>
        watch.place === undefined ? watch.event : `${watch.event} in ${watch.place}`,
      );
      output.out(
        [
          "Varys is running.",
          ...(version === undefined ? [] : [`  Version: ${versionWords(version)}`]),
          ...places.map((place) => `  ${place.name}: ${senses(place)}`),
          `  Agents: ${open.length === 0 ? "none open" : open.join(", ")}`,
          ...(waits.length === 0 ? [] : [`  Waiting once for: ${waits.join(", ")}`]),
          ...(behind === undefined ? [] : [`  ! ${behind}`]),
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

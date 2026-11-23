import type { ControlClient } from "../../control/control-client.js";
import type { Command } from "../command.js";

/** What the doctor asks the running Varys: devices, places and the sessions it knows. */
export function runningChecks(client: ControlClient) {
  return {
    sensors: () => client.sensors(),
    places: () => client.places(),
    agents: () => client.agents(),
  };
}

export const command: Command = {
  help: [
    {
      name: "doctor",
      summary: "Check every part of the setup and print a fix for anything wrong",
      details:
        "It changes nothing, so it is safe to run any time. Run it while Varys runs to check devices, audio and your sessions too.",
    },
  ],
  run: async (_args, { output, paths, env, client }) => {
    const { doctor } = await import("../../setup/doctor.js");
    return (await doctor({ paths, output, env, ...runningChecks(client) })) === 0 ? 0 : 1;
  },
};

import { parseArgs } from "node:util";
import { clockTime } from "../../core/clock.js";
import { defined } from "../../core/defined.js";
import { parseDuration } from "../../routines/duration.js";
import { maxWatchMs, watchEventProblem } from "../../senses/watches.js";
import { type Command, fail } from "../command.js";

/**
 * `varys when doorbell --say "Someone's at the door"`: Varys waits for the event, once, and
 * says the line when it happens. Without an event, lists what Varys is waiting for.
 */
export const command: Command = {
  help: [
    {
      name: "when",
      args: "[<event> --say <line>] [--place <place>] [--within <time>] [--cancel]",
      summary:
        "Wait once for an event, such as doorbell or person_entered, and say a line when it happens",
      details: "Alone, it lists what Varys waits for.",
      options: [
        ["--say <line>", "What Varys says when it happens"],
        ["--place <place>", "Only there"],
        ["--within <time>", "How long to wait, e.g. 30m or 2h, at most 24h"],
        ["--cancel", "Stop waiting for that event"],
      ],
      examples: [
        'varys when doorbell --say "Someone is at the door."',
        'varys when person_entered --say "Welcome back." --within 2h',
        "varys when",
        "varys when --cancel doorbell",
      ],
    },
  ],
  run: async (args, { output, client }) => {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        say: { type: "string" },
        place: { type: "string" },
        within: { type: "string" },
        cancel: { type: "boolean" },
      },
    });
    const [event] = positionals;
    try {
      if (values.cancel === true) {
        if (event === undefined) {
          output.err("Usage: varys when --cancel <event>");
          return 2;
        }
        const stopped = await client.cancelWhen(event);
        output.out(
          stopped.length === 0
            ? `Varys wasn't waiting for ${event}.`
            : `Stopped waiting for ${event}.`,
        );
        return 0;
      }
      if (event === undefined) {
        const watches = await client.watches();
        if (watches.length === 0) output.out("Varys isn't waiting for anything.");
        for (const watch of watches) {
          const until = clockTime(watch.until);
          const place = watch.place === undefined ? "" : ` in ${watch.place}`;
          const say = watch.say === undefined ? "" : `, says "${watch.say}"`;
          output.out(`${watch.event}${place}: for ${watch.by}${say}, until ${until}`);
        }
        if (watches.length > 0) output.out("To stop waiting for one: varys when --cancel <event>");
        return 0;
      }
      const problem = watchEventProblem(event);
      const withinMs = values.within === undefined ? undefined : parseDuration(values.within);
      if (problem !== undefined || values.say === undefined) {
        output.err(
          problem ?? 'Usage: varys when <event> --say "<line>" [--place <place>] [--within 2h]',
        );
        return 2;
      }
      if (values.within !== undefined && (withinMs === undefined || withinMs > maxWatchMs)) {
        output.err("--within must be a duration of at most 24h, like 30m or 2h");
        return 2;
      }
      const watch = await client.when({
        event,
        say: values.say,
        ...defined({ place: values.place }),
        ...(withinMs === undefined ? {} : { withinMs: Math.max(60_000, withinMs) }),
        by: "a script",
      });
      const until = clockTime(watch.until);
      const senses =
        watch.lookout !== undefined
          ? ` Varys is ${watch.lookout}.`
          : watch.near !== undefined && watch.near.length > 0
            ? ` It isn't something Varys can hear or see; close ones: ${watch.near.join(", ")}.`
            : "";
      output.out(`Waiting for ${watch.event} until ${until}.${senses}`);
      return 0;
    } catch (error) {
      return fail(output, error);
    }
  },
};

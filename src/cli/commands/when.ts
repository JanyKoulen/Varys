import { parseArgs } from "node:util";
import { userToolsVariable } from "../../agents/environment.js";
import { maxActionLength, sendOkProblem } from "../../control/control-protocol.js";
import { clockTime } from "../../core/clock.js";
import { parseDuration } from "../../routines/duration.js";
import { maxWatchMs, seenEventName, watchEventProblem } from "../../senses/watches.js";
import { type Command, fail } from "../command.js";

/**
 * `varys when doorbell --say "Someone's at the door"`: Varys waits for the event, once, and
 * says the line when it happens, or with `--action` runs the default agent to do something then.
 * Without an event, lists what Varys is waiting for.
 */
export const command: Command = {
  help: [
    {
      name: "when",
      args: "[<event> | --see <what>] [--say <line>] [--action <what>] [--cancel]",
      summary:
        "Wait once for an event, such as doorbell or person_entered, and say a line or act when it happens",
      details: "Alone, it lists what Varys waits for.",
      options: [
        [
          "--see <what>",
          "Instead of an event, something a camera could show, in words: your agent is asked about the picture when it changes",
        ],
        ["--say <line>", "What Varys says when it happens"],
        ["--action <what>", "What the default agent does then, with your own tools"],
        [
          "--send-ok",
          "Varys asks you now, out loud, whether the action's message may go out then without asking again",
        ],
        [
          "--send-to <who>",
          'With --send-ok, who the message goes to, e.g. "Anna Example <anna@example.com>"; repeat for more. A send to anyone else is asked',
        ],
        ["--place <place>", "Only there"],
        ["--within <time>", "How long to wait, e.g. 30m or 2h, at most 24h"],
        ["--cancel", "Stop waiting for that event"],
      ],
      examples: [
        'varys when doorbell --say "Someone is at the door."',
        'varys when person_entered --say "Welcome back." --within 2h',
        'varys when doorbell --action "Check the camera and tell me if it\'s a delivery."',
        'varys when --see "a package by the front door" --say "Your package is here."',
        'varys when --cancel --see "a package by the front door"',
        "varys when",
        "varys when --cancel doorbell",
      ],
    },
  ],
  run: async (args, { output, client, env }) => {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        say: { type: "string" },
        see: { type: "string" },
        action: { type: "string" },
        place: { type: "string" },
        within: { type: "string" },
        cancel: { type: "boolean" },
        "send-to": { type: "string", multiple: true },
        "send-ok": { type: "boolean" },
      },
    });
    const see = values.see?.trim() || undefined;
    const event = positionals[0] ?? (see === undefined ? undefined : seenEventName(see));
    try {
      if (values.cancel === true) {
        if (event === undefined) {
          output.err('Usage: varys when --cancel <event>, or varys when --cancel --see "<what>"');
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
          const sees = watch.see === undefined ? "" : `, to see ${watch.see}`;
          const place = watch.place === undefined ? "" : ` in ${watch.place}`;
          const say = watch.say === undefined ? "" : `, says "${watch.say}"`;
          const action = watch.action === undefined ? "" : `, then: ${watch.action}`;
          const to = watch.sendTo === undefined ? "" : ` to ${watch.sendTo.join(", ")}`;
          const sends = watch.sendOk === true ? ` (its message${to} goes out unasked)` : "";
          output.out(
            `${watch.event}${sees}${place}: for ${watch.by}${say}${action}${sends}, until ${until}`,
          );
        }
        if (watches.length > 0) output.out("To stop waiting for one: varys when --cancel <event>");
        return 0;
      }
      const problem = watchEventProblem(event);
      const withinMs = values.within === undefined ? undefined : parseDuration(values.within);
      const action = values.action?.trim() || undefined;
      if (problem !== undefined || (values.say === undefined && action === undefined)) {
        output.err(
          problem ??
            'Usage: varys when <event> --say "<line>" --action "<what to do>" [--place <place>] [--within 2h], or --see "<what>" in place of <event>',
        );
        return 2;
      }
      if (action !== undefined && action.length > maxActionLength) {
        output.err(`--action can be at most ${maxActionLength} characters`);
        return 2;
      }
      const sendOk = values["send-ok"] === true;
      const sendOkWrong = sendOk
        ? sendOkProblem(action, values["send-to"], {
            sendOk: "--send-ok",
            action: "--action",
            sendTo: "--send-to",
          })
        : undefined;
      if (sendOkWrong !== undefined) {
        output.err(sendOkWrong);
        return 2;
      }
      // What `--action` runs has the user's own tools: a run of Varys's granted less can't plant one.
      if (action !== undefined && env.VARYS_RUN !== undefined && env[userToolsVariable] !== "1") {
        output.err(
          "This run can't leave Varys something to do later, since that would have tools this run doesn't. Leave out --action.",
        );
        return 1;
      }
      if (values.within !== undefined && (withinMs === undefined || withinMs > maxWatchMs)) {
        output.err("--within must be a duration of at most 24h, like 30m or 2h");
        return 2;
      }
      const watch = await client.when({
        event,
        see,
        say: values.say,
        action,
        place: values.place,
        ...(withinMs === undefined ? {} : { withinMs: Math.max(60_000, withinMs) }),
        ...(sendOk ? { sendOk, sendTo: values["send-to"] } : {}),
        by: "a script",
      });
      const until = clockTime(watch.until);
      const senses =
        watch.lookout !== undefined
          ? ` Varys is ${watch.lookout}.`
          : watch.near !== undefined && watch.near.length > 0
            ? ` It isn't something Varys can hear or see; close ones: ${watch.near.join(", ")}.`
            : "";
      const sends = !sendOk
        ? ""
        : watch.sendOk === true
          ? " Its message goes out then without asking again."
          : " Without a yes, its message is asked about when it happens.";
      output.out(`Waiting for ${watch.event} until ${until}.${senses}${sends}`);
      return 0;
    } catch (error) {
      return fail(output, error);
    }
  },
};

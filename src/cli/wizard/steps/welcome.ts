import { partNames } from "../parts.js";
import { type Prompter, skipped } from "../prompts.js";

/**
 * How setup goes on. Quick takes what it finds and the recommended choice wherever there is one,
 * asking only what it can't know; Custom asks every question, with what is set now picked; Keep,
 * on a computer set up before, changes nothing and checks it all.
 */
export type SetupPace = "quick" | "custom" | "keep";

export interface WelcomeFacts {
  /** What setup downloads before Varys can hear "Hey Varys" and see the user, in megabytes. */
  megabytes: number;
  /** The folder for routines and Varys's own chats, the way the user would type it. */
  agentFolder: string;
  mac: boolean;
  /** Setup starts Varys at the end for the user to say hi. */
  tryIt: boolean;
  /** Setup ran on this computer before: config.json was there. */
  before: boolean;
}

/**
 * The first screen. The first time: what setup will do and roughly how long it takes, before
 * anything changes, then Quick or Custom. After that: keep, review or start over, where starting
 * over sets the old settings aside with `startOver`, which resolves with where they went.
 * Esc takes Quick the first time and Keep after.
 */
export async function welcomeStep(
  p: Prompter,
  facts: WelcomeFacts,
  startOver: () => Promise<string>,
): Promise<SetupPace> {
  p.intro("eyes, ears and a voice for your coding agent");
  if (facts.before) {
    p.say("Varys is already set up on this computer.");
    p.say(`To change one part only: \`varys setup <part>\`, for ${partNames()}.`, "quiet");
    p.heading("What do you want to do?");
    const next = await p.select("", [
      { value: "keep", label: "Keep it", detail: "change nothing, check it all works" },
      { value: "custom", label: "Review", detail: "go through every choice, with yours picked" },
      {
        value: "fresh",
        label: "Start over",
        detail: "set up from scratch; your settings are kept aside",
      },
    ]);
    if (next === "keep" || next === skipped) return "keep";
    if (next === "custom") return "custom";
    p.done(`Your old settings are in ${await startOver()}`);
  } else {
    p.say(`Setup takes ${facts.tryIt ? "a few minutes" : "about two minutes"}. It will:`);
    for (const line of plan(facts)) p.say(`· ${line}`, "quiet");
    p.say("Esc skips a question, Ctrl+C stops. Running setup again keeps what you set.", "quiet");
  }
  p.heading("How do you want to set up?");
  const pace = await p.select<SetupPace>("", [
    { value: "quick", label: "Quick", detail: "use what it finds, ask only what it must" },
    { value: "custom", label: "Custom", detail: "go through every choice" },
  ]);
  return pace === skipped ? "quick" : pace;
}

function plan(facts: WelcomeFacts): string[] {
  return [
    "connect Varys to the coding agents on this computer",
    facts.megabytes > 0
      ? `set up how Varys speaks and listens, and download ${facts.megabytes} MB so it hears "Hey Varys" and sees you`
      : "set up how Varys speaks and listens",
    ...(facts.mac ? ["ask what Varys and its chats may use on this Mac"] : []),
    ...(facts.tryIt ? ["start Varys so you can say hi"] : []),
    "help you pick a few things for Varys to do from today",
    `keep your routines and Varys's chats in ${facts.agentFolder}, a folder you can open`,
  ];
}

import { type Prompter, skipped } from "../prompts.js";

/**
 * How setup goes on: Quick takes what it finds and the recommended choice wherever there is one,
 * asking only what it can't know; Custom asks every question.
 */
export type SetupPace = "quick" | "custom";

export interface WelcomeFacts {
  /** What setup downloads before Varys can hear "Hey Varys" and see the user, in megabytes. */
  megabytes: number;
  /** The folder for routines and Varys's own chats, the way the user would type it. */
  agentFolder: string;
  mac: boolean;
  /** Setup starts Varys at the end for the user to say hi. */
  tryIt: boolean;
}

/**
 * The first screen: what setup will do and roughly how long it takes, before anything changes,
 * then Quick or Custom. Esc takes Quick.
 */
export async function welcomeStep(p: Prompter, facts: WelcomeFacts): Promise<SetupPace> {
  p.intro("eyes, ears and a voice for your coding agent");
  p.say(`Setup takes ${facts.tryIt ? "a few minutes" : "about two minutes"}. It will:`);
  for (const line of plan(facts)) p.say(`· ${line}`, "quiet");
  p.say("Esc skips a question, Ctrl+C stops. Running setup again keeps what you set.", "quiet");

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
      ? `set up how Varys hears and speaks, and download ${facts.megabytes} MB so it hears "Hey Varys" and sees you`
      : "set up how Varys hears and speaks",
    ...(facts.mac ? ["ask what Varys's chats may do in this Mac's apps"] : []),
    ...(facts.tryIt ? ["start Varys so you can say hi"] : []),
    `keep your routines and Varys's chats in ${facts.agentFolder}, a folder you can open`,
  ];
}

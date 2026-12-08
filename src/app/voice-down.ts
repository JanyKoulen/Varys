import type { KeyCheck } from "../setup/key-check.js";

// The one line Varys says and shows when the live voice drops a conversation by itself: what went
// wrong (a key OpenAI turned down, no credit, no network, a dropped connection) and the one thing
// to do about it.

export interface VoiceDownOptions {
  /** Asks OpenAI whether the key works, to tell a key it turns down from a network that is down. */
  checkKey: () => Promise<KeyCheck>;
  /** Shows a line in the terminal: what happened, then the one thing to do. */
  warn: (line: string) => void;
  now?: () => number;
}

/** A check this recent is used again, so wake after wake doesn't ask OpenAI each time. */
const reuseCheckMs = 30_000;
/** The same line shows again only after this long, so the terminal isn't filled with it. */
const showAgainMs = 10 * 60_000;
const statusPage = "https://status.openai.com";
const billingPage = "https://platform.openai.com/settings/organization/billing";

/** What Varys says, and what the terminal shows. */
interface Explained {
  said: string;
  shown: string;
}

const keyRejected = (detail: string): Explained => ({
  said: "I can't hear you: OpenAI turned down my API key. Run varys setup in a terminal to give me a new one.",
  shown: `The live voice couldn't connect: OpenAI turned down the API key${detail === "" ? "" : ` (${detail})`}. Run \`varys setup\` to set a new one.`,
});

/** Why the live voice couldn't connect, from what the key check found. */
function fromCheck(check: KeyCheck): Explained {
  if (check.ok) {
    return {
      said: "I can't hear you: OpenAI's live voice didn't answer. Try again in a minute.",
      shown: `The live voice couldn't connect, though the key and the internet connection work. Try again in a minute; ${statusPage} says whether OpenAI is down.`,
    };
  }
  if (check.rejected) return keyRejected(check.detail);
  if (check.status !== undefined) {
    return {
      said: "I can't hear you: OpenAI isn't answering properly right now. Try again in a minute.",
      shown: `The live voice couldn't connect: OpenAI answered ${check.detail}. Try again in a minute; ${statusPage} says whether OpenAI is down.`,
    };
  }
  return {
    said: "I can't hear you: I can't reach OpenAI. Check this computer's internet connection.",
    shown: `The live voice couldn't connect: ${check.detail}`,
  };
}

/**
 * Says why Varys can't hear the user when the live voice ended a conversation by itself, as the
 * conversation's `voiceDown`. Errors are worded the way good command lines word them (the Rust
 * compiler's "help:" line, gh's "run gh auth login", clig.dev's "rewrite errors for humans"):
 * what happened, then the one thing to do. A session that never connected doesn't say why, so a
 * quick key check tells a key OpenAI turns down from a computer that is offline.
 */
export function createVoiceDown(
  options: VoiceDownOptions,
): (reason: string) => Promise<string | undefined> {
  const now = options.now ?? Date.now;
  let checked: { at: number; result: Promise<KeyCheck> } | undefined;
  const shownAt = new Map<string, number>();

  const check = () => {
    if (checked === undefined || now() - checked.at > reuseCheckMs) {
      checked = { at: now(), result: options.checkKey() };
    }
    return checked.result;
  };

  const show = (line: string) => {
    const last = shownAt.get(line);
    if (last !== undefined && now() - last < showAgainMs) return;
    shownAt.set(line, now());
    options.warn(line);
  };

  return async (reason) => {
    let explained: Explained;
    switch (reason) {
      case "could_not_connect":
        explained = fromCheck(await check());
        break;
      case "connection_lost": {
        // It was working a moment ago: a check that finds nothing wrong means a blip.
        const result = await check();
        explained = result.ok
          ? {
              said: "I lost my connection to OpenAI. Say Hey Varys to start again.",
              shown:
                'The live voice lost its connection to OpenAI; the key and the internet connection work. Say "Hey Varys" to start again.',
            }
          : fromCheck(result);
        break;
      }
      case "key_rejected":
        explained = keyRejected("");
        break;
      case "out_of_credit":
        explained = {
          said: "I can't hear you: the OpenAI account is out of credit. Add some on OpenAI's billing page, then say Hey Varys again.",
          shown: `The live voice stopped: the OpenAI account is out of credit or at its spend limit. Add credit at ${billingPage}, then try again.`,
        };
        break;
      default:
        return undefined;
    }
    show(explained.shown);
    return explained.said;
  };
}

import { join } from "node:path";
import { errorMessage } from "../core/unknown.js";
import type { Places } from "../server/places.js";
import type { NearbyDevice } from "../server/start.js";
import { lastGoodConfigPath } from "../setup/config.js";
import { createConfigNotice } from "./config-notice.js";
import { createMissingDevices } from "./missing-devices.js";
import { createNewDevices, KNOWN_DEVICES_FILE } from "./new-devices.js";

// What Varys says once a conversation has ended, and never in the middle of one: a mistake in
// config.json first, with an offer to fix it, then what is wrong with the voice, then a device
// picked for a place that can't be reached, else a device new to the home. One thing at a time,
// a moment after the conversation's last words.

/** A pause after a conversation ends, so what Varys says next isn't said over its last words. */
const AFTER_CONVERSATION_MS = 1500;

export interface AfterConversationParts {
  places?: Pick<Places, "list" | "choose">;
  /** Devices found on the network that the user hasn't added yet, such as cameras. */
  nearby?: () => NearbyDevice[];
  /** Hands a request to Varys's own agent to set up a device, e.g. asking for its password. */
  setUpDevice?: (request: string, deviceId: string) => Promise<void>;
  /** Hands a request to Varys's own agent; false when it has none. How config.json is fixed. */
  handToAgent?: (request: string, deviceId: string) => Promise<boolean>;
  /** What is wrong with config.json, when Varys started on the last copy that worked. */
  configMistake?: string;
  /** What is wrong with the voice the user picked; said once, after the first conversation. */
  voiceProblem?: string;
  /** Asks the user out loud; only their own voice answers. */
  ask: (question: string, deviceId: string, timeoutMs: number) => Promise<string>;
  say: (text: string, deviceId: string) => Promise<void>;
  /** Varys's own folder, where the devices it knows are kept. */
  home: string;
  configFile: string;
  log: (line: string) => void;
  now: () => number;
  /** The pause after a conversation before Varys says more there; tests take none. */
  pauseMs?: number;
}

export interface AfterConversation {
  /** A conversation on the device ended: says there what is waiting to be said, if anything. */
  ended(deviceId: string): void;
  /** What is wrong with config.json now; undefined once it is right. */
  configProblem(mistake: string | undefined): void;
  /** Looks every so often for devices new to the home and devices gone. */
  follow(every: (ms: number, task: () => Promise<void>, label: string) => void): void;
  /** Says nothing more, and resolves once what is being said has been said. */
  stop(): Promise<void>;
}

export function createAfterConversation(parts: AfterConversationParts): AfterConversation {
  const { say, log } = parts;
  // A device new to the home is offered once, right after a conversation.
  const newDevices =
    parts.places === undefined
      ? undefined
      : createNewDevices({
          places: parts.places,
          nearby: parts.nearby,
          setUp: parts.setUpDevice,
          ask: parts.ask,
          say,
          file: join(parts.home, KNOWN_DEVICES_FILE),
          log,
          now: parts.now,
          // The pause after a conversation is taken once, below, for both.
          pauseMs: 0,
        });
  // A device picked for a place that can't be reached is said, once, after a conversation.
  const missingDevices =
    parts.places === undefined
      ? undefined
      : createMissingDevices({ places: parts.places, say, log, now: parts.now });
  // A mistake in config.json is said after a conversation, with an offer to fix it.
  const configNotice = createConfigNotice({
    ask: parts.ask,
    say,
    handToAgent: parts.handToAgent,
    file: parts.configFile,
    lastGood: lastGoodConfigPath(parts.configFile),
    log,
  });
  configNotice.problem(parts.configMistake);
  /** What Varys says after the last conversation, which stopping waits for. */
  let afterLast: Promise<void> = Promise.resolve();
  /** Said once, after the first conversation. */
  let voiceProblem = parts.voiceProblem;
  let stopping = false;

  const afterConversation = async (deviceId: string) => {
    await new Promise((resolve) => {
      // So it isn't said over the conversation's last words.
      setTimeout(resolve, parts.pauseMs ?? AFTER_CONVERSATION_MS).unref?.();
    });
    if (stopping) return;
    if (await configNotice.afterConversation(deviceId)) return;
    if (stopping) return;
    if (voiceProblem !== undefined) {
      const line = voiceProblem;
      voiceProblem = undefined;
      log("telling the user what is wrong with the voice");
      await say(line, deviceId);
      return;
    }
    try {
      if (await missingDevices?.afterConversation(deviceId)) return;
    } catch (error) {
      log(`telling of a missing device failed: ${errorMessage(error)}`);
    }
    if (stopping) return;
    await newDevices?.afterConversation(deviceId);
  };

  return {
    ended: (deviceId) => {
      afterLast = afterLast.then(() => afterConversation(deviceId)).catch(() => {});
    },
    configProblem: (mistake) => configNotice.problem(mistake),
    follow: (every) => {
      if (newDevices !== undefined) {
        every(60_000, () => newDevices.look(), "noting the devices found");
      }
      if (missingDevices !== undefined) {
        every(30_000, async () => missingDevices.look(), "noting the devices gone");
      }
    },
    stop: async () => {
      stopping = true;
      await afterLast;
    },
  };
}

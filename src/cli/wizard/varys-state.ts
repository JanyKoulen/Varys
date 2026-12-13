import { setTimeout as sleep } from "node:timers/promises";
import type { ControlClient } from "../../control/control-client.js";
import type { ViewState } from "../../control/control-protocol.js";
import type { Prompter } from "./prompts.js";

// What the wizard reads from the Varys it started: its devices and its microphone's level, as
// the live view gets them.

/** Follows the running Varys until `ready` says yes; keeps trying while it is still starting. */
export async function waitForState(
  client: Pick<ControlClient, "watch">,
  ready: (state: ViewState) => boolean,
  signal: AbortSignal,
  onState: (state: ViewState) => void = () => {},
): Promise<ViewState> {
  while (!signal.aborted) {
    const stop = new AbortController();
    const abort = () => stop.abort();
    signal.addEventListener("abort", abort);
    let found: ViewState | undefined;
    try {
      await client.watch((state) => {
        onState(state);
        if (found === undefined && ready(state)) {
          found = state;
          stop.abort();
        }
      }, stop.signal);
    } catch {
      // Not running yet, or it just restarted.
    } finally {
      signal.removeEventListener("abort", abort);
    }
    if (found !== undefined) return found;
    await sleep(500, undefined, { signal }).catch(() => {});
  }
  throw new Error("stopped waiting");
}

/**
 * The microphone's level as a bar, for a step where the user talks. The level is already on a
 * decibel scale, so a quiet room stays low and talking fills most of it.
 */
export const levelBar = (paint: Prompter["paint"], level: number) => {
  const full = Math.round(Math.min(1, Math.max(0, level)) * 20);
  return `${paint("mic", "quiet")} ${paint("█".repeat(full), "listen")}${paint("░".repeat(20 - full), "faint")}`;
};

export const cameraOn = (state: ViewState) =>
  state.places.some((place) => place.devices.camera?.on);
export const microphoneOn = (state: ViewState) =>
  state.places.some((place) => place.devices.microphone?.on);
export const speakerOn = (state: ViewState) =>
  state.places.some((place) => place.devices.speaker?.on);
export const soundOn = (state: ViewState) => microphoneOn(state) && speakerOn(state);

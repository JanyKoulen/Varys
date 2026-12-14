import { type ChildProcess, spawn } from "node:child_process";
import { runProgram } from "../core/run.js";

// What the ways the computer records and plays on Linux (linux-audio.ts) and Windows
// (windows-audio.ts) share, and what computer-audio.ts runs them through.

/** `computerAudio` in config.json. */
export interface ComputerAudioSettings {
  /** The sound system's name for the microphone to use; its default one when unset. */
  microphone?: string;
  /** The sound system's name for the speaker to use; its default one when unset. */
  speaker?: string;
  /**
   * The microphone doesn't hear the speaker: headphones, or a speakerphone that cancels echo
   * itself. Varys then keeps listening while it talks, so the user can talk over it.
   */
  noEcho?: boolean;
}

/** One way to record and play on this computer. */
export interface AudioBackend {
  /** How the log names it, e.g. "PulseAudio with echo cancelling". */
  label: string;
  /**
   * Whether the microphone hears Varys's own voice; false makes Varys deaf while it talks. It may
   * change once recording starts, as when an echo canceller can't start.
   */
  readonly echoCancelling: boolean;
  /**
   * Starts recording (48 kHz mono PCM16 on its stdout) and playing (the same on its stdin).
   * One process may do both.
   */
  start(): { recorder: ChildProcess; player: ChildProcess };
  /** Undoes what setting it up changed, such as loading an echo canceller. */
  close?(): Promise<void>;
  /**
   * Before starting again after a stop: sets up again what the sound system lost, such as an
   * echo canceller it dropped when it restarted. Fails when it can't, so nothing starts on
   * devices that aren't the ones Varys means.
   */
  recover?(): Promise<void>;
  /**
   * Looks at the sound system's default microphone and speaker, the ones its settings pick, and
   * sets up again for them when they changed since, as when headphones are plugged in. Whether
   * they did: recording and playing then start again. A sound system whose recording and playing
   * follow its defaults by themselves leaves this out.
   */
  followDefaults?(): Promise<boolean>;
}

/** A helper's exit code when it can't open the microphone or speaker: starting again won't help. */
export const EXIT_NO_DEVICE = 2;

export type Run = (command: string, args: string[]) => Promise<{ stdout: string }>;
type Spawn = (command: string, args: string[]) => ChildProcess;

/** What a backend runs commands and starts processes through; tests fake them. */
export interface BackendDeps {
  run?: Run;
  spawn?: Spawn;
  /**
   * Runs `undo` as Varys exits, should it stop without closing the audio. Returns a function
   * that calls it off, once the audio closed and undid it itself.
   */
  atExit?: (undo: () => void) => () => void;
}

export const defaultRun: Run = async (command, args) => ({
  stdout: await runProgram(command, args, { timeout: 5000 }),
});
export const defaultSpawn: Spawn = (command, args) =>
  spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
export const defaultAtExit = (undo: () => void) => {
  process.once("exit", undo);
  return () => {
    process.off("exit", undo);
  };
};

/** Whether a command runs: how a backend finds out its tools are installed. */
export async function works(command: Run, name: string, args: string[]): Promise<boolean> {
  try {
    await command(name, args);
    return true;
  } catch {
    return false;
  }
}

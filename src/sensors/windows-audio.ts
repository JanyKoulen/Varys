import {
  type AudioBackend,
  type BackendDeps,
  type ComputerAudioSettings,
  defaultSpawn,
  EXIT_NO_DEVICE,
} from "./audio-backend.js";
import { eachLine } from "./helper-process.js";
import { buildWindowsHelper } from "./windows-helper.js";

// The computer's own microphone and speaker on Windows, through a small helper that the C#
// compiler built into Windows makes once (windows-helper.ts), as the Mac's helper is made with
// Swift.

/** Builds the Windows audio helper, the first time and whenever its source changes. */
export function buildWindowsAudio(binDir: string, log: (line: string) => void) {
  return buildWindowsHelper(
    { file: "windows-audio.cs", name: "varys-audio", what: "the Windows audio helper" },
    binDir,
    log,
  );
}

/** The helper's exit code when Windows' echo canceller stopped working. */
const EXIT_ECHO_STOPPED = 3;

/**
 * Windows, through its helper. On Windows' default microphone and speaker it records through
 * Windows' own echo canceller, so the user can talk over Varys. When the canceller doesn't
 * start, or stops, the helper records without it, and Varys doesn't listen while it talks.
 */
export async function windowsBackend(
  settings: ComputerAudioSettings,
  binDir: string,
  log: (line: string) => void,
  deps: BackendDeps = {},
  build = buildWindowsAudio,
): Promise<AudioBackend | { reason: string }> {
  const built = await build(binDir, log);
  if (!built.ok) return { reason: built.reason };
  const start = deps.spawn ?? defaultSpawn;
  // The ones config.json names, else Windows' default ones, which it follows as they change.
  const args = [
    ...(settings.microphone === undefined ? [] : ["--microphone", settings.microphone]),
    ...(settings.speaker === undefined ? [] : ["--speaker", settings.speaker]),
  ];
  // The canceller works on the default devices only, and headphones need none.
  let cancelEcho = args.length === 0 && settings.noEcho !== true;
  /** Whether the running helper cancels echo; unknown until it is ready. */
  let cancelling: boolean | undefined;
  const withoutEcho = () => {
    if (!cancelEcho) return;
    cancelEcho = false;
    log(
      "Computer audio goes on without echo cancelling, so Varys doesn't listen while it talks; " +
        'with headphones, "computerAudio": { "noEcho": true } lets you talk over it',
    );
  };
  return {
    label: cancelEcho ? "Windows audio with Windows' echo cancelling" : "Windows audio",
    get echoCancelling() {
      return settings.noEcho === true || (cancelEcho && cancelling !== false);
    },
    start() {
      const asked = cancelEcho;
      cancelling = undefined;
      const helper = start(built.path, asked ? [...args, "--echo-cancelling"] : args);
      eachLine(helper.stderr, (line) => {
        if (line === "ready with echo cancelling") cancelling = true;
        if (line !== "ready") return;
        cancelling = false;
        // It said why it couldn't start the canceller just before.
        if (asked) withoutEcho();
      });
      helper.once("exit", (code: number | null) => {
        // The canceller stopped working, or the helper died starting it: the next start goes
        // without it.
        const diedStarting =
          cancelling === undefined && code !== null && code !== 0 && code !== EXIT_NO_DEVICE;
        if (asked && (code === EXIT_ECHO_STOPPED || diedStarting)) withoutEcho();
      });
      return { recorder: helper, player: helper };
    },
  };
}

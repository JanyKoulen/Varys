import {
  type AudioBackend,
  type BackendDeps,
  type ComputerAudioSettings,
  defaultSpawn,
} from "./audio-backend.js";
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

/** Windows, through its helper. It has no echo cancelling of its own yet. */
export async function windowsBackend(
  settings: ComputerAudioSettings,
  binDir: string,
  log: (line: string) => void,
  deps: BackendDeps = {},
): Promise<AudioBackend | { reason: string }> {
  const built = await buildWindowsAudio(binDir, log);
  if (!built.ok) return { reason: built.reason };
  const start = deps.spawn ?? defaultSpawn;
  // The ones config.json names, else Windows' default ones, which it follows as they change.
  const args = [
    ...(settings.microphone === undefined ? [] : ["--microphone", settings.microphone]),
    ...(settings.speaker === undefined ? [] : ["--speaker", settings.speaker]),
  ];
  return {
    label: "Windows audio",
    echoCancelling: settings.noEcho === true,
    start() {
      const helper = start(built.path, args);
      return { recorder: helper, player: helper };
    },
  };
}

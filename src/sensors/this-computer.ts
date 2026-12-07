import { COMPUTER_AUDIO_DEVICE_ID, COMPUTER_AUDIO_NAME } from "./computer-audio.js";
import { MAC_AUDIO_DEVICE_ID, MAC_AUDIO_NAME } from "./mac-audio.js";
import { COMPUTER_DEVICE_ID, COMPUTER_DEVICE_NAME } from "./protocol.js";

// The computer Varys runs on, as devices: its own microphone and speaker (the Mac's, or another
// computer's) and the console page, which sees through its webcam. They are all one spot, where
// the user is when they are at the computer.

/** This computer's own audio, the Mac's first: places prefer it for hearing and speaking. */
export const OWN_AUDIO = [
  { id: MAC_AUDIO_DEVICE_ID, name: MAC_AUDIO_NAME },
  { id: COMPUTER_AUDIO_DEVICE_ID, name: COMPUTER_AUDIO_NAME },
] as const;
export type OwnAudioId = (typeof OWN_AUDIO)[number]["id"];

/** Whether a device is this computer's own microphone and speaker. */
export function isOwnAudio(deviceId: string): deviceId is OwnAudioId {
  return OWN_AUDIO.some(({ id }) => id === deviceId);
}

/** Whether a device is one of this computer's own: its audio or the console page. */
export function isThisComputer(deviceId: string): boolean {
  return deviceId === COMPUTER_DEVICE_ID || isOwnAudio(deviceId);
}

/** This computer's devices: its own audio that is on, then the console page. */
export function thisComputerDevices(
  audioOn: (id: OwnAudioId) => boolean,
): { id: string; name: string }[] {
  return [
    ...OWN_AUDIO.filter(({ id }) => audioOn(id)).map(({ id, name }) => ({ id, name })),
    { id: COMPUTER_DEVICE_ID, name: COMPUTER_DEVICE_NAME },
  ];
}

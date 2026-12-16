/** The devices picked on the page; undefined where the browser should pick. */
export interface DeviceChoice {
  cameraId: string | undefined;
  microphoneId: string | undefined;
  speakerId: string | undefined;
}

export interface DevicePickerElements {
  camera: HTMLSelectElement;
  microphone?: HTMLSelectElement;
  speaker?: HTMLSelectElement;
}

export interface DevicePicker {
  choice(): DeviceChoice;
  /** Re-reads the device list, e.g. after permission was granted and labels became visible. */
  refresh(): Promise<void>;
  /** Whether this browser can send audio to a chosen speaker. */
  readonly speakerSelectable: boolean;
}

type SinkCapable = { setSinkId(id: string): Promise<void> };

function canChooseSpeaker(): boolean {
  return typeof HTMLMediaElement !== "undefined" && "setSinkId" in HTMLMediaElement.prototype;
}

/** Routes a context's or element's output to a speaker; an empty id means the default. */
export async function useSpeaker(
  output: AudioContext | HTMLMediaElement,
  speakerId: string | undefined,
) {
  if (!("setSinkId" in output)) return;
  await (output as SinkCapable).setSinkId(speakerId ?? "");
}

const KINDS = {
  camera: { kind: "videoinput", noun: "Camera" },
  microphone: { kind: "audioinput", noun: "Microphone" },
  speaker: { kind: "audiooutput", noun: "Speaker" },
} as const;

/**
 * Fills camera, microphone and speaker selects from the browser's device list, remembers
 * the choice in localStorage under `storageKey`, and calls `onChange` when it changes.
 */
export function createDevicePicker(
  elements: DevicePickerElements,
  storageKey: string,
  onChange: (choice: DeviceChoice) => void,
): DevicePicker {
  const speakerSelectable = canChooseSpeaker();
  const saved = (name: keyof typeof KINDS) =>
    localStorage.getItem(`${storageKey}.${name}`) ?? undefined;

  const entries = (Object.keys(KINDS) as Array<keyof typeof KINDS>).flatMap((name) => {
    const select = elements[name];
    return select === undefined ? [] : [{ name, select }];
  });

  const choice = (): DeviceChoice => {
    const value = (select: HTMLSelectElement | undefined) =>
      select === undefined || select.value === "" ? undefined : select.value;
    return {
      cameraId: value(elements.camera),
      microphoneId: value(elements.microphone),
      speakerId: speakerSelectable ? value(elements.speaker) : undefined,
    };
  };

  for (const { name, select } of entries) {
    select.addEventListener("change", () => {
      if (select.value === "") localStorage.removeItem(`${storageKey}.${name}`);
      else localStorage.setItem(`${storageKey}.${name}`, select.value);
      onChange(choice());
    });
  }
  if (elements.speaker !== undefined && !speakerSelectable) elements.speaker.disabled = true;

  const refresh = async () => {
    const devices = await navigator.mediaDevices.enumerateDevices();
    for (const { name, select } of entries) {
      const { kind, noun } = KINDS[name];
      const matching = devices.filter((device) => device.kind === kind && device.deviceId !== "");
      const current = select.value || saved(name);
      const options = [new Option("Default", "")];
      matching.forEach((device, index) => {
        if (device.deviceId === "default") return;
        options.push(new Option(device.label || `${noun} ${index + 1}`, device.deviceId));
      });
      select.replaceChildren(...options);
      select.value = options.some((option) => option.value === current) ? (current ?? "") : "";
    }
  };

  // A page on plain HTTP, where pairing starts, has no media devices.
  navigator.mediaDevices?.addEventListener("devicechange", () => {
    // A failed refresh leaves the previous list in place, which is still usable.
    refresh().catch(() => undefined);
  });

  return { choice, refresh, speakerSelectable };
}

import { createDevicePicker } from "./device-picker";
import {
  type LinkAuth,
  type LinkState,
  openSensorLink,
  type SensorLink,
  storedDeviceToken,
  takePairingToken,
} from "./link";
import { createPlayer, type Player } from "./playback";
import { type CaptureStatus, type Streaming, startStreaming } from "./streaming";

function element<T extends HTMLElement>(id: string, type: new () => T): T {
  const found = document.getElementById(id);
  if (!(found instanceof type)) throw new Error(`missing #${id}`);
  return found;
}

const status = element("status", HTMLElement);
const errorLine = element("error", HTMLElement);
const indicator = element("indicator", HTMLElement);
const pairForm = element("pair-form", HTMLFormElement);
const nameInput = element("device-name", HTMLInputElement);
const controls = element("controls", HTMLElement);
const startButton = element("start", HTMLButtonElement);
const stopButton = element("stop", HTMLButtonElement);
const preview = element("preview", HTMLVideoElement);

let link: SensorLink | undefined;
let streaming: Streaming | undefined;
let context: AudioContext | undefined;
let player: Player | undefined;

function showPickerError(error: unknown): void {
  showError(`Could not list cameras: ${error instanceof Error ? error.message : error}`);
}

const picker = createDevicePicker(
  { camera: element("camera-select", HTMLSelectElement) },
  "varys.sensor",
  () => {
    if (streaming === undefined) return;
    streaming.stop();
    streaming = undefined;
    begin();
  },
);
picker.refresh().catch(showPickerError);

function defaultName(): string {
  const agent = navigator.userAgent;
  if (/iPhone/.test(agent)) return "iPhone";
  if (/iPad/.test(agent)) return "iPad";
  if (/Android/.test(agent)) return "Android phone";
  return "Phone";
}

function showError(message: string | undefined): void {
  errorLine.textContent = message ?? "";
  errorLine.hidden = message === undefined;
}

function showCapture({ camera, microphone }: CaptureStatus): void {
  const active = camera || microphone;
  indicator.hidden = !active;
  indicator.textContent =
    camera && microphone
      ? "Watching and listening"
      : camera
        ? "Watching (microphone off)"
        : "Listening (camera off)";
  document.title = active ? "● Varys sensor" : "Varys sensor";
  startButton.hidden = active;
  stopButton.hidden = !active;
}

function showState(state: LinkState): void {
  switch (state.kind) {
    case "connecting":
      status.textContent = "Connecting to your computer…";
      break;
    case "ready":
      status.textContent = `Connected as ${state.name}.`;
      controls.hidden = false;
      if (streaming !== undefined) link?.send({ type: "status", ...streaming.status });
      break;
    case "offline":
      status.textContent = "Lost the connection to your computer. Retrying…";
      break;
    case "rejected":
    case "revoked":
      stopStreaming();
      controls.hidden = true;
      status.textContent =
        state.kind === "revoked"
          ? "This phone was removed in the Varys console. Scan a new QR code to add it again."
          : state.message;
      break;
  }
}

function stopStreaming(): void {
  streaming?.stop();
  streaming = undefined;
  player?.stop();
}

function connect(auth: LinkAuth): void {
  link = openSensorLink(auth, {
    onState: showState,
    onPlayback: (chunk) => player?.play(chunk),
    onPlayStop: (streamId) => player?.cancel(streamId),
    onPlayEnd(streamId) {
      const done = player?.finished(streamId) ?? Promise.resolve({ gaps: 0 });
      done.then(({ gaps }) => link?.send({ type: "played", streamId, gaps }));
    },
  });
}

function begin(): void {
  if (link === undefined || context === undefined) return;
  startButton.disabled = true;
  startStreaming(link, {
    context,
    cameraId: picker.choice().cameraId,
    preview,
    keepAwake: true,
    onStatus: showCapture,
    onError: showError,
  }).then(
    (started) => {
      streaming = started;
      startButton.disabled = false;
      // Camera names are only visible once the browser has been given access.
      picker.refresh().catch(showPickerError);
    },
    (error: unknown) => {
      startButton.disabled = false;
      showError(
        error instanceof DOMException && error.name === "NotAllowedError"
          ? "Camera and microphone access was denied. Allow it in the browser settings and try again."
          : `Could not start the camera or microphone: ${error instanceof Error ? error.message : error}`,
      );
    },
  );
}

startButton.addEventListener("click", () => {
  if (link === undefined || streaming !== undefined) return;
  showError(undefined);
  // Created inside the click so mobile browsers allow audio output.
  context ??= new AudioContext();
  player ??= createPlayer(context);
  context.resume().catch((error: unknown) => {
    showError(`Audio is blocked: ${error instanceof Error ? error.message : error}`);
  });
  begin();
});

stopButton.addEventListener("click", stopStreaming);

const pairingToken = takePairingToken();
const deviceToken = storedDeviceToken();

if (pairingToken !== undefined) {
  nameInput.value = defaultName();
  pairForm.hidden = false;
  status.textContent = "Give this phone a name so you can recognize it in the console.";
  pairForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const name = nameInput.value.trim();
    if (name === "") return;
    pairForm.hidden = true;
    connect({ pairingToken, name });
  });
} else if (deviceToken !== undefined) {
  connect({ deviceToken });
} else {
  status.textContent =
    "To add this phone, open the Varys console on your computer and scan the QR code.";
}

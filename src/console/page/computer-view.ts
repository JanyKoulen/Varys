import { createDevicePicker, useSpeaker } from "../../sensors/page/device-picker";
import { openSensorLink, type SensorLink } from "../../sensors/page/link";
import { createPlayer, type Player } from "../../sensors/page/playback";
import { type CaptureStatus, type Streaming, startStreaming } from "../../sensors/page/streaming";
import { element } from "./dom";

/**
 * Streams this computer's camera and microphone from the console tab, the same way a phone
 * streams from the sensor page, and plays Varys's voice on the chosen speaker.
 */
export function createComputerView(): void {
  const startButton = element("computer-start", HTMLButtonElement);
  const stopButton = element("computer-stop", HTMLButtonElement);
  const testButton = element("speaker-test", HTMLButtonElement);
  const indicator = element("computer-indicator", HTMLElement);
  const message = element("computer-message", HTMLElement);
  const speakerNote = element("speaker-note", HTMLElement);
  const preview = element("computer-preview", HTMLVideoElement);

  let link: SensorLink | undefined;
  let streaming: Streaming | undefined;
  let context: AudioContext | undefined;
  let player: Player | undefined;

  const showMessage = (text: string) => {
    message.textContent = text;
    message.hidden = text === "";
  };

  const showCapture = ({ camera, microphone }: CaptureStatus) => {
    const active = camera || microphone;
    indicator.hidden = !active;
    indicator.textContent =
      camera && microphone
        ? "This computer is watching and listening"
        : camera
          ? "This computer is watching (microphone off)"
          : "This computer is listening (camera off)";
    document.title = active ? "● Varys console" : "Varys console";
    startButton.hidden = active || link !== undefined;
    stopButton.hidden = !active && link === undefined;
  };

  const picker = createDevicePicker(
    {
      camera: element("camera-select", HTMLSelectElement),
      microphone: element("microphone-select", HTMLSelectElement),
      speaker: element("speaker-select", HTMLSelectElement),
    },
    "varys.computer",
    (choice) => {
      if (context !== undefined) applySpeaker(context, choice.speakerId);
      if (streaming !== undefined) restart();
    },
  );
  speakerNote.hidden = picker.speakerSelectable;
  const refreshDevices = () => {
    picker.refresh().catch((error: unknown) => {
      showMessage(`Could not list devices: ${error instanceof Error ? error.message : error}`);
    });
  };
  refreshDevices();

  function applySpeaker(audio: AudioContext, speakerId: string | undefined) {
    useSpeaker(audio, speakerId).catch((error: unknown) => {
      showMessage(`Could not switch speaker: ${error instanceof Error ? error.message : error}`);
    });
  }

  function audioContext(): AudioContext {
    if (context === undefined) {
      context = new AudioContext();
      player = createPlayer(context);
      applySpeaker(context, picker.choice().speakerId);
    }
    context.resume().catch((error: unknown) => {
      showMessage(`Audio is blocked: ${error instanceof Error ? error.message : error}`);
    });
    return context;
  }

  function beginCapture(activeLink: SensorLink, audio: AudioContext) {
    const { cameraId, microphoneId } = picker.choice();
    startStreaming(activeLink, {
      context: audio,
      cameraId,
      microphoneId,
      preview,
      keepAwake: false,
      onStatus: showCapture,
      onError: showMessage,
    }).then(
      (started) => {
        if (link !== activeLink) {
          started.stop();
          return;
        }
        streaming = started;
        // Device names are only visible once the browser has been given access.
        refreshDevices();
      },
      (error: unknown) => {
        showMessage(
          error instanceof DOMException && error.name === "NotAllowedError"
            ? "Camera and microphone access was denied. Allow it for this page and try again."
            : `Could not start the camera or microphone: ${error instanceof Error ? error.message : error}`,
        );
        stop();
      },
    );
  }

  function start() {
    if (link !== undefined) return;
    showMessage("");
    const audio = audioContext();
    const activeLink = openSensorLink(
      { local: true },
      {
        onState(state) {
          if (state.kind === "ready") {
            if (streaming === undefined) beginCapture(activeLink, audio);
            else activeLink.send({ type: "status", ...streaming.status });
          } else if (state.kind === "rejected" || state.kind === "revoked") {
            showMessage(state.kind === "rejected" ? state.message : "Disconnected.");
            stop();
          } else if (state.kind === "offline") {
            showMessage("Lost the connection to Varys. Retrying…");
          }
        },
        onPlayback: (chunk) => player?.play(chunk),
        onPlayStop: (streamId) => player?.cancel(streamId),
        onPlayEnd(streamId) {
          const done = player?.finished(streamId) ?? Promise.resolve({ gaps: 0 });
          done.then(({ gaps }) => activeLink.send({ type: "played", streamId, gaps }));
        },
      },
    );
    link = activeLink;
    showCapture({ camera: false, microphone: false });
  }

  function stop() {
    streaming?.stop();
    streaming = undefined;
    player?.stop();
    link?.close();
    link = undefined;
    showCapture({ camera: false, microphone: false });
  }

  function restart() {
    const activeLink = link;
    if (activeLink === undefined || context === undefined) return;
    streaming?.stop();
    streaming = undefined;
    beginCapture(activeLink, context);
  }

  startButton.addEventListener("click", start);
  stopButton.addEventListener("click", stop);
  testButton.addEventListener("click", () => {
    const audio = audioContext();
    const oscillator = audio.createOscillator();
    const gain = audio.createGain();
    gain.gain.setValueAtTime(0.2, audio.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.6);
    oscillator.frequency.value = 660;
    oscillator.connect(gain).connect(audio.destination);
    oscillator.start();
    oscillator.stop(audio.currentTime + 0.6);
  });
}

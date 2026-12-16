import { createDevicePicker } from "./device-picker";
import { tellWhenInUse } from "./in-use";
import {
  forgetPairingToken,
  type LinkAuth,
  type LinkState,
  openSensorLink,
  type SensorLink,
  storeDeviceToken,
  storedDeviceToken,
  takePairingToken,
} from "./link";
import { mediaProblem } from "./media-problem";
import { anotherWay, keptOrigins, movedAddress, takeHandedToken } from "./other-ways";
import { type PageFetch, whereToPair } from "./stable-name";
import { type CaptureStatus, type Streaming, startStreaming } from "./streaming";
import {
  authorityName,
  BY_ADDRESS_NOTE,
  GUIDED_MARK,
  guideSteps,
  notTrustedYet,
  phoneKind,
  rememberGuided,
  trustsCertificate,
  wasGuided,
} from "./trust-guide";

// The page a phone opens to become one of Varys's cameras, microphones and speakers. It pairs with
// the code from the QR code, helps the phone trust the computer's certificate, then streams its
// camera and holds an audio call with Varys until the user stops it. It runs in the phone's
// browser: like every page, it imports only other page files and browser-safe ones such as
// ../protocol.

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
const trustGuide = element("trust-guide", HTMLElement);
const trustSteps = element("trust-steps", HTMLOListElement);
const trustDone = element("trust-done", HTMLButtonElement);
const trustSkip = element("trust-skip", HTMLButtonElement);

let link: SensorLink | undefined;
let streaming: Streaming | undefined;
/**
 * Counts starts and stops. Starting takes a moment (the browser asks for the camera); a start
 * that finishes after a stop or a newer start lets its camera go instead of streaming.
 */
let attempt = 0;
/** Plays Varys's voice from the audio call. */
const voice = document.createElement("audio");
voice.autoplay = true;
// The phone in the user's hand is where they are, so Varys speaks from it.
tellWhenInUse(document, () => link?.send({ type: "in-use" }));

function showPickerError(error: unknown): void {
  showError(`Could not list cameras: ${error instanceof Error ? error.message : error}`);
}

const picker = createDevicePicker(
  { camera: element("camera-select", HTMLSelectElement) },
  "varys.sensor",
  () => {
    if (streaming === undefined) return;
    stopStreaming();
    begin();
  },
);
/**
 * Over plain HTTP, where the pairing link opens, the page can't use the camera or microphone: it
 * only checks that this phone trusts Varys's certificate, then moves to HTTPS to pair.
 */
const startingOnPlainHttp = !window.isSecureContext;
if (!startingOnPlainHttp) picker.refresh().catch(showPickerError);

function defaultName(): string {
  const agent = navigator.userAgent;
  if (/iPhone/.test(agent)) return "iPhone";
  if (/iPad/.test(agent)) return "iPad";
  if (/Android/.test(agent)) return "Android phone";
  return "Phone";
}

function showError(message: string | undefined): void {
  errorLine.textContent = message ?? "";
  errorLine.hidden = message === undefined || message === "";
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
  document.title = active ? "● Varys camera" : "Varys camera";
  document.body.toggleAttribute("data-live", active);
  startButton.hidden = active;
  stopButton.hidden = !active;
}

function showState(state: LinkState): void {
  document.body.dataset.link = state.kind;
  switch (state.kind) {
    case "connecting":
      status.textContent = "Connecting to your computer…";
      break;
    case "ready":
      status.textContent = `Connected as ${state.name}.`;
      controls.hidden = false;
      if (streaming !== undefined) {
        link?.send({ type: "status", ...streaming.status });
        // Varys dropped the old call along with the old connection.
        streaming.redial();
      }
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
  attempt += 1;
  streaming?.stop();
  streaming = undefined;
}

/** Tries in a row after which the page looks for another way to the computer. */
const LOST_AFTER = 3;
let lookingElsewhere = false;

/**
 * The page's way to the computer stopped working, e.g. the computer was renamed or got another
 * address: moves to another way it answers on, keeping this phone's pairing.
 */
async function lookElsewhere(failures: number): Promise<void> {
  const token = storedDeviceToken();
  if (failures < LOST_AFTER || lookingElsewhere || token === undefined) return;
  lookingElsewhere = true;
  try {
    const origin = await anotherWay({
      origins: keptOrigins(localStorage),
      here: location.origin,
      fetch: (input, init) => fetch(input, init),
    });
    if (origin === undefined) return;
    link?.close();
    location.replace(movedAddress(origin, token));
  } finally {
    lookingElsewhere = false;
  }
}

/**
 * A page on an address moves to the computer's name once this phone reaches it there with a
 * trusted certificate, so a later address change doesn't lose it.
 */
async function moveToNameWhenReady(): Promise<void> {
  const token = storedDeviceToken();
  if (token === undefined || location.hostname.endsWith(".local")) return;
  const place = await whereToPair({ location, fetch: pageFetch });
  if (place.at !== "name") return;
  link?.close();
  location.replace(movedAddress(place.origin, token));
}

function connect(auth: LinkAuth): void {
  let movedOn = false;
  link = openSensorLink(auth, {
    onState: (state) => {
      showState(state);
      if (state.kind === "ready" && !movedOn && streaming === undefined) {
        movedOn = true;
        void moveToNameWhenReady();
      }
    },
    onCallAnswer: (callId, sdp) => streaming?.answered(callId, sdp),
    onTakePhoto: (photoId) => streaming?.takePhoto(photoId),
    onLost: (failures) => void lookElsewhere(failures),
  });
}

function begin(): void {
  if (link === undefined) return;
  const mine = ++attempt;
  startButton.disabled = true;
  startStreaming(link, {
    cameraId: picker.choice().cameraId,
    preview,
    voice,
    keepAwake: true,
    onStatus: showCapture,
    onError: showError,
  }).then(
    (started) => {
      startButton.disabled = false;
      // Stopped while starting, e.g. the phone was removed in the console.
      if (mine !== attempt) {
        started.stop();
        return;
      }
      streaming = started;
      // Camera names are only visible once the browser has been given access.
      picker.refresh().catch(showPickerError);
    },
    (error: unknown) => {
      startButton.disabled = false;
      if (mine !== attempt) return;
      showError(mediaProblem(error, window.isSecureContext));
    },
  );
}

startButton.addEventListener("click", () => {
  if (link === undefined || streaming !== undefined) return;
  showError(undefined);
  // Started inside the click so mobile browsers allow it to play once the call is up.
  voice.srcObject = new MediaStream();
  voice.play().catch(() => undefined);
  begin();
});

stopButton.addEventListener("click", stopStreaming);

// A page that moved here from another way to the computer brought this phone's pairing along.
const handed = takeHandedToken(location, history);
if (handed !== undefined) storeDeviceToken(handed);
// The page on plain HTTP showed the steps, or found them done: they aren't shown again.
if (location.hash.endsWith(GUIDED_MARK)) rememberGuided(localStorage);
const pairingToken = takePairingToken();
const deviceToken = storedDeviceToken();

/** Shows the form that names this phone, then pairs it. */
function showPairForm(
  pairingToken: string,
  note = "Give this phone a name so you can recognize it in the console.",
): void {
  nameInput.value = defaultName();
  pairForm.hidden = false;
  status.textContent = note;
  pairForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const name = nameInput.value.trim();
    if (name === "") return;
    pairForm.hidden = true;
    connect({ pairingToken, name });
  });
}

const pageFetch: PageFetch = (input, init) => fetch(input, init);

/**
 * Pairs on the computer's name: moves there with the pairing code, or shows the form when the
 * page is there already. False when this phone can't go there yet.
 */
async function moveToStableName(pairingToken: string): Promise<boolean> {
  const place = await whereToPair({ location, fetch: pageFetch });
  if (place.at === "address") return false;
  if (place.at === "here") {
    showPairForm(pairingToken);
    return true;
  }
  forgetPairingToken();
  location.replace(`${place.origin}/sensor/#pair=${pairingToken}`);
  return true;
}

const phone = phoneKind(navigator.userAgent, navigator.maxTouchPoints);

/**
 * Walks the phone through trusting Varys's certificate, once, before it pairs: then the page
 * has no warning, and the phone stays paired when the computer's address changes. `done` runs
 * when the user says the steps are done; `skip` pairs without them.
 */
async function guideTrust(actions: { done(): Promise<void>; skip(): void }): Promise<void> {
  const steps = guideSteps(phone, await authorityName(pageFetch));
  trustSteps.replaceChildren(
    ...steps.map((step) => Object.assign(document.createElement("li"), { textContent: step })),
  );
  status.textContent = "One more thing, once for this phone.";
  trustGuide.hidden = false;
  trustSkip.addEventListener("click", () => {
    trustGuide.hidden = true;
    showError(undefined);
    actions.skip();
  });
  trustDone.addEventListener("click", () => {
    trustDone.disabled = true;
    showError(undefined);
    void actions.done().finally(() => {
      trustDone.disabled = false;
    });
  });
}

/** Pairs on the computer's HTTPS address, as the page on plain HTTP hands over to it. */
function pairSecurely(pairingToken: string): void {
  forgetPairingToken();
  location.replace(`https://${location.host}/sensor/#pair=${pairingToken}${GUIDED_MARK}`);
}

/**
 * The start of pairing, on plain HTTP: a phone that trusts the certificate goes straight on;
 * another first sees how to trust it, instead of a warning, and Done checks that it does.
 */
async function startPairing(pairingToken: string): Promise<void> {
  const secureOrigin = `https://${location.host}`;
  status.textContent = "Looking for your computer…";
  if (await trustsCertificate(secureOrigin, pageFetch)) {
    pairSecurely(pairingToken);
    return;
  }
  await guideTrust({
    done: async () => {
      if (await trustsCertificate(secureOrigin, pageFetch)) {
        pairSecurely(pairingToken);
        return;
      }
      showError(notTrustedYet(phone));
      // Done is at the bottom of the steps, the message above them.
      errorLine.scrollIntoView({ behavior: "smooth", block: "center" });
    },
    skip: () => pairSecurely(pairingToken),
  });
}

/**
 * Pairs on HTTPS: on the computer's name when this phone reaches it there with a trusted
 * certificate, otherwise on the address, after the steps if this phone hasn't seen them.
 */
async function pair(pairingToken: string): Promise<void> {
  status.textContent = "Looking for your computer…";
  if (await moveToStableName(pairingToken)) return;
  if (wasGuided(localStorage)) {
    showPairForm(pairingToken);
    return;
  }
  await guideTrust({
    done: async () => {
      if (await moveToStableName(pairingToken)) return;
      // The phone may trust the certificate and still not find the computer by name. Pairing
      // by address works the same; the page moves to the name later if the phone reaches it.
      rememberGuided(localStorage);
      trustGuide.hidden = true;
      showPairForm(pairingToken, BY_ADDRESS_NOTE);
    },
    skip: () => showPairForm(pairingToken),
  });
}

if (startingOnPlainHttp) {
  if (pairingToken === undefined) location.replace(`https://${location.host}${location.pathname}`);
  else void startPairing(pairingToken);
} else if (pairingToken !== undefined) {
  // A phone that trusts Varys's certificate pairs on the computer's name instead of its
  // address, so a new address later doesn't unpair it. The one-time code goes along unused.
  void pair(pairingToken);
} else if (deviceToken !== undefined) {
  connect({ deviceToken });
} else {
  document.body.dataset.link = "unpaired";
  status.textContent =
    "To add this phone, open the Varys console on your computer and scan the QR code.";
}

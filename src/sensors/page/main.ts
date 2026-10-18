import { type LinkState, openSensorLink, storedDeviceToken, takePairingToken } from "./link";

function element<T extends HTMLElement>(id: string, type: new () => T): T {
  const found = document.getElementById(id);
  if (!(found instanceof type)) throw new Error(`missing #${id}`);
  return found;
}

const status = element("status", HTMLElement);
const pairForm = element("pair-form", HTMLFormElement);
const nameInput = element("device-name", HTMLInputElement);

function defaultName(): string {
  const agent = navigator.userAgent;
  if (/iPhone/.test(agent)) return "iPhone";
  if (/iPad/.test(agent)) return "iPad";
  if (/Android/.test(agent)) return "Android phone";
  return "Phone";
}

function showState(state: LinkState): void {
  switch (state.kind) {
    case "connecting":
      status.textContent = "Connecting to your computer…";
      break;
    case "ready":
      status.textContent = `Connected as ${state.name}.`;
      break;
    case "offline":
      status.textContent = "Lost the connection to your computer. Retrying…";
      break;
    case "rejected":
      status.textContent = state.message;
      break;
    case "revoked":
      status.textContent =
        "This phone was removed in the Varys console. Scan a new QR code to add it again.";
      break;
  }
}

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
    openSensorLink({ pairingToken, name }, { onState: showState });
  });
} else if (deviceToken !== undefined) {
  openSensorLink({ deviceToken }, { onState: showState });
} else {
  status.textContent =
    "To add this phone, open the Varys console on your computer and scan the QR code.";
}

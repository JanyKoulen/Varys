import { type ConsoleDevice, type ConsoleServerMessage, consoleProtocols } from "../protocol";
import { createComputerView } from "./computer-view";
import { type ConsoleConnection, connectConsole } from "./connection";
import { create, element, relativeTime } from "./dom";
import { createEyeView } from "./eye-view";
import { takeConsoleKey } from "./key";
import { createLiveView } from "./live-view";
import { createPairingView } from "./pairing-view";
import { placeItems } from "./places-view";
import { timelineItems, usageRows } from "./timeline-view";

// The console: the page on this computer whose link `varys start` shows. It shows Varys's voice
// state, the devices and places, what Varys sees, a timeline and token use, pairs phones with a QR
// code, and can stream this computer's own camera and microphone. It runs in the browser and only
// reaches Varys over its WebSocket with the console's key.

const status = element("status", HTMLElement);
const errorBanner = element("error", HTMLElement);
const deviceList = element("device-list", HTMLUListElement);
const networkAddress = element("network-address", HTMLElement);
const activityList = element("activity-list", HTMLOListElement);
const usageBody = element("usage-rows", HTMLTableSectionElement);
const placeList = element("place-list", HTMLElement);

const key = takeConsoleKey();
const protocols = key === undefined ? [] : consoleProtocols(key);
const connection: ConsoleConnection =
  key === undefined
    ? { send() {} }
    : connectConsole(protocols, {
        onMessage: render,
        onState(connected) {
          status.textContent = connected ? "Connected" : "Reconnecting…";
          document.body.dataset.link = connected ? "ready" : "offline";
          if (connected) eye.reconnected();
        },
      });
if (key === undefined) {
  status.textContent = "Not connected";
  document.body.dataset.link = "offline";
  errorBanner.textContent = "Run varys console in a terminal: it opens the console with its key.";
  errorBanner.hidden = false;
}
const pairing = createPairingView(() => connection.send({ type: "create-pairing" }));
const live = createLiveView();
const eye = createEyeView((message) => connection.send(message));
let knownDevices: Set<string> | undefined;
createComputerView(protocols);

// Opened from `varys setup`: point at the one button the terminal is waiting for.
if (location.hash === "#setup") {
  element("setup-note", HTMLElement).hidden = false;
  const start = element("computer-start", HTMLButtonElement);
  start.scrollIntoView({ block: "center" });
  start.focus();
}

function captureText({ camera, microphone }: ConsoleDevice): string {
  if (camera && microphone) return "watching and listening";
  if (camera) return "watching";
  if (microphone) return "listening";
  return "idle";
}

function deviceItem(device: ConsoleDevice): HTMLLIElement {
  const remove = create("button", { text: "Remove" });
  remove.addEventListener("click", () => {
    if (confirm(`Remove ${device.name}? It will need a new QR code to connect again.`)) {
      connection.send({ type: "revoke", deviceId: device.id });
    }
  });
  const state = device.connected
    ? `Connected · ${captureText(device)}`
    : `Last seen ${relativeTime(device.lastSeenAt)}`;
  return create(
    "li",
    { className: device.connected ? "device connected" : "device" },
    create("span", { text: device.name, className: "device-name" }),
    create("span", { text: state, className: "device-state" }),
    remove,
  );
}

function render(message: ConsoleServerMessage): void {
  switch (message.type) {
    case "status":
      networkAddress.textContent =
        message.sensorUrls.length === 0
          ? "No network connection found. Phones need to be on the same Wi-Fi as this computer."
          : `Phones connect to ${message.sensorUrls.map((url) => new URL(url).host).join(" or ")}.`;
      break;
    case "devices":
      if (knownDevices !== undefined && message.devices.some((d) => !knownDevices?.has(d.id))) {
        pairing.hide();
      }
      knownDevices = new Set(message.devices.map((device) => device.id));
      deviceList.replaceChildren(
        ...(message.devices.length === 0
          ? [create("li", { text: "No phones yet.", className: "empty" })]
          : message.devices.map(deviceItem)),
      );
      break;
    case "places":
      placeList.replaceChildren(
        ...placeItems(message.places, (request) => connection.send(request)),
      );
      break;
    case "pairing":
      pairing.show(message.links, message.expiresAt);
      break;
    case "error":
      errorBanner.textContent = message.message;
      errorBanner.hidden = false;
      break;
    case "activity":
      activityList.replaceChildren(...timelineItems(message.entries));
      break;
    case "usage":
      usageBody.replaceChildren(...usageRows(message.days));
      break;
    case "live":
      live.update(message.live);
      break;
    case "eye":
      eye.update(message.eye);
      break;
  }
}

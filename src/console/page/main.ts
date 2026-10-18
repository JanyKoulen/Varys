import type { ConsoleDevice, ConsoleServerMessage } from "../protocol";
import { createComputerView } from "./computer-view";
import { connectConsole } from "./connection";
import { create, element, relativeTime } from "./dom";
import { createPairingView } from "./pairing-view";

const status = element("status", HTMLElement);
const errorBanner = element("error", HTMLElement);
const deviceList = element("device-list", HTMLUListElement);
const networkAddress = element("network-address", HTMLElement);
const activityList = element("activity-list", HTMLOListElement);

const connection = connectConsole({
  onMessage: render,
  onState(connected) {
    status.textContent = connected ? "Connected to Varys." : "Reconnecting…";
  },
});
const pairing = createPairingView(() => connection.send({ type: "create-pairing" }));
let knownDevices: Set<string> | undefined;
createComputerView();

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
    case "pairing":
      pairing.show(message.links, message.expiresAt);
      break;
    case "error":
      errorBanner.textContent = message.message;
      errorBanner.hidden = false;
      break;
    case "activity":
      activityList.replaceChildren(
        ...(message.entries.length === 0
          ? [create("li", { text: "Nothing has happened yet.", className: "empty" })]
          : message.entries
              .slice()
              .reverse()
              .map((entry) => {
                const time = create("time", {
                  text: new Date(entry.at).toLocaleTimeString(),
                });
                time.dateTime = entry.at;
                return create(
                  "li",
                  { className: "activity" },
                  time,
                  create("span", { text: entry.text }),
                );
              })),
      );
      break;
  }
}

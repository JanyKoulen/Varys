import type { ConsoleServerMessage } from "../protocol";
import { connectConsole } from "./connection";

function element<T extends HTMLElement>(id: string, type: new () => T): T {
  const found = document.getElementById(id);
  if (!(found instanceof type)) throw new Error(`missing #${id}`);
  return found;
}

const status = element("status", HTMLElement);
const sensorUrls = element("sensor-urls", HTMLUListElement);

function render(message: ConsoleServerMessage): void {
  switch (message.type) {
    case "status": {
      const items = message.sensorUrls.map((url) => {
        const item = document.createElement("li");
        item.textContent = url;
        return item;
      });
      if (items.length === 0) {
        const item = document.createElement("li");
        item.textContent = "No network connection found.";
        items.push(item);
      }
      sensorUrls.replaceChildren(...items);
      break;
    }
  }
}

connectConsole({
  onMessage: render,
  onState(connected) {
    status.textContent = connected ? "Connected to Varys." : "Reconnecting…";
  },
});

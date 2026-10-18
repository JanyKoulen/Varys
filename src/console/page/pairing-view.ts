import { create, element } from "./dom";
import { drawQrCode } from "./qr";

export interface PairingView {
  show(links: string[], expiresAt: number): void;
  hide(): void;
}

export function createPairingView(requestCode: () => void): PairingView {
  const button = element("add-phone", HTMLButtonElement);
  const panel = element("pairing", HTMLElement);
  const canvas = element("pairing-qr", HTMLCanvasElement);
  const expiry = element("pairing-expiry", HTMLElement);
  const addressPicker = element("pairing-address", HTMLSelectElement);
  const noNetwork = element("pairing-no-network", HTMLElement);
  let timer: ReturnType<typeof setInterval> | undefined;
  let links: string[] = [];

  button.addEventListener("click", requestCode);
  addressPicker.addEventListener("change", () => {
    const link = links[addressPicker.selectedIndex];
    if (link !== undefined) drawQrCode(canvas, link);
  });

  const tick = (expiresAt: number) => {
    const remaining = Math.max(0, Math.round((expiresAt - Date.now()) / 1000));
    if (remaining === 0) {
      clearInterval(timer);
      canvas.hidden = true;
      expiry.textContent = "This code has expired.";
      button.textContent = "New code";
      return;
    }
    const minutes = Math.floor(remaining / 60);
    const seconds = String(remaining % 60).padStart(2, "0");
    expiry.textContent = `Works once. Expires in ${minutes}:${seconds}.`;
  };

  return {
    show(nextLinks, expiresAt) {
      links = nextLinks;
      panel.hidden = false;
      button.textContent = "New code";
      clearInterval(timer);
      const [first] = links;
      noNetwork.hidden = first !== undefined;
      canvas.hidden = first === undefined;
      addressPicker.hidden = links.length < 2;
      addressPicker.replaceChildren(
        ...links.map((link) => create("option", { text: new URL(link).host })),
      );
      if (first === undefined) {
        expiry.textContent = "";
        return;
      }
      drawQrCode(canvas, first);
      tick(expiresAt);
      timer = setInterval(() => tick(expiresAt), 1000);
    },
    hide() {
      clearInterval(timer);
      panel.hidden = true;
      button.textContent = "Add a phone";
    },
  };
}

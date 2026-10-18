import qrcode from "qrcode-generator";

const QUIET_ZONE = 4;

/** Draws `text` as a QR code, dark on white so phone cameras read it in dark mode too. */
export function drawQrCode(canvas: HTMLCanvasElement, text: string, size = 256): void {
  const code = qrcode(0, "M");
  code.addData(text);
  code.make();
  const modules = code.getModuleCount();
  const cell = Math.max(1, Math.floor(size / (modules + QUIET_ZONE * 2)));
  const pixels = cell * (modules + QUIET_ZONE * 2);
  canvas.width = pixels;
  canvas.height = pixels;
  const context = canvas.getContext("2d");
  if (context === null) throw new Error("Canvas 2D is not available");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, pixels, pixels);
  context.fillStyle = "#000";
  for (let row = 0; row < modules; row++) {
    for (let col = 0; col < modules; col++) {
      if (code.isDark(row, col)) {
        context.fillRect((col + QUIET_ZONE) * cell, (row + QUIET_ZONE) * cell, cell, cell);
      }
    }
  }
}

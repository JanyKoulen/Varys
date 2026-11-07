import type { ConsoleClientMessage, EyeState } from "../protocol";
import { element } from "./dom";

const youColor = "#39ff88";
const otherColor = "#00e5ff";
const soundColor = "#ffb000";

/**
 * What Varys sees: a small picture of the camera it looks through, with a bracket around each
 * face it found and the sounds it hears. Off until the user asks to see it, and only while the
 * tab is visible, so no picture is taken that nobody looks at.
 */
export function createEyeView(send: (message: ConsoleClientMessage) => void) {
  const toggle = element("eye-toggle", HTMLButtonElement);
  const stage = element("eye-stage", HTMLElement);
  const canvas = element("eye-canvas", HTMLCanvasElement);
  const note = element("eye-note", HTMLElement);
  const context = canvas.getContext("2d");
  const picture = new Image();
  let open = false;
  let latest: EyeState | undefined;

  const watching = () => open && document.visibilityState === "visible";
  const follow = () => send({ type: "eye", on: watching() });

  const bracket = (x: number, y: number, w: number, h: number, color: string) => {
    if (context === null) return;
    const arm = Math.max(6, Math.min(w, h) * 0.22);
    context.strokeStyle = color;
    context.lineWidth = 2;
    context.beginPath();
    for (const [cx, cy, dx, dy] of [
      [x, y, 1, 1],
      [x + w, y, -1, 1],
      [x, y + h, 1, -1],
      [x + w, y + h, -1, -1],
    ] as const) {
      context.moveTo(cx + dx * arm, cy);
      context.lineTo(cx, cy);
      context.lineTo(cx, cy + dy * arm);
    }
    context.stroke();
  };

  const label = (text: string, x: number, y: number, color: string) => {
    if (context === null) return;
    context.font = "600 12px system-ui, sans-serif";
    const width = context.measureText(text).width + 12;
    context.fillStyle = "rgba(5, 6, 12, 0.75)";
    context.fillRect(x, y, width, 20);
    context.fillStyle = color;
    context.textBaseline = "middle";
    context.fillText(text, x + 6, y + 10);
    return width;
  };

  const draw = () => {
    const eye = latest;
    if (context === null || eye === undefined || !picture.complete) return;
    const width = picture.naturalWidth;
    const height = picture.naturalHeight;
    if (width === 0) return;
    canvas.width = width;
    canvas.height = height;
    context.drawImage(picture, 0, 0);
    for (const face of eye.faces) {
      const x = face.x * width;
      const y = face.y * height;
      const w = face.width * width;
      const h = face.height * height;
      const color = face.you ? youColor : otherColor;
      bracket(x, y, w, h, color);
      const words = face.you ? "You" : eye.knowsYou ? "Someone else" : "A face";
      label(words, x, Math.max(0, y - 24), color);
    }
    let left = 8;
    for (const sound of eye.hears.slice(0, 3)) {
      left += (label(`♪ ${sound}`, left, height - 28, soundColor) ?? 0) + 6;
    }
  };
  picture.addEventListener("load", draw);

  toggle.addEventListener("click", () => {
    open = !open;
    toggle.textContent = open ? "Hide" : "Show what Varys sees";
    toggle.setAttribute("aria-expanded", String(open));
    stage.hidden = !open;
    if (!open) latest = undefined;
    follow();
  });
  document.addEventListener("visibilitychange", follow);

  return {
    /** The connection came back: ask again if the picture is open. */
    reconnected() {
      if (watching()) follow();
    },
    update(eye: EyeState | undefined) {
      if (!open) return;
      latest = eye;
      canvas.hidden = eye === undefined;
      note.textContent =
        eye === undefined
          ? "No camera is on. Start the camera below, or pick one under Microphone, camera and speaker."
          : `${eye.camera} · updated every second · the picture stays on this computer`;
      if (eye !== undefined) picture.src = eye.image;
    },
  };
}

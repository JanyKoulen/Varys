import type { LiveState, LiveVoice } from "../protocol";
import { element } from "./dom";
import { createSwitchboardView } from "./switchboard-view";

/** The look of each voice state: its colour, its word, and a line on what to do. */
const looks: Record<LiveVoice, { color: string; word: string; hint: string }> = {
  ready: { color: "#00e5ff", word: "Ready", hint: "Say “Hey Varys”." },
  listening: { color: "#00e5ff", word: "Listening", hint: "Go on, Varys is listening." },
  working: { color: "#ffb000", word: "Working", hint: "Varys is on it." },
  asking: { color: "#ff3860", word: "Waiting for you", hint: "Varys asked you something." },
  speaking: { color: "#ff2bd6", word: "Speaking", hint: "" },
  "no mic": {
    color: "#6b7394",
    word: "No microphone",
    hint: "Start the camera and microphone below, or connect a phone.",
  },
};

const ticks = 56;

/**
 * The live panel at the top of the console: one ring that shows what the voice is doing. It
 * breathes when ready, follows the microphone while listening, turns while working and pulses
 * while speaking. It draws only while the tab is visible, and holds still for reduced motion.
 */
export function createLiveView(): { update(live: LiveState): void } {
  const panel = element("live", HTMLElement);
  const canvas = element("live-orb", HTMLCanvasElement);
  const word = element("live-word", HTMLElement);
  const hint = element("live-hint", HTMLElement);
  const context = canvas.getContext("2d");
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  const board = createSwitchboardView(element("live-board", HTMLCanvasElement));

  let state: LiveState | undefined;
  /** The microphone level drawn, eased towards the latest so the ring doesn't jitter. */
  let level = 0;
  let frame: number | undefined;

  const draw = (time: number) => {
    frame = undefined;
    if (context === null || state === undefined) return;
    const size = canvas.clientWidth;
    const scale = Math.min(2, devicePixelRatio || 1);
    if (canvas.width !== Math.round(size * scale)) {
      canvas.width = Math.round(size * scale);
      canvas.height = Math.round(size * scale);
    }
    context.setTransform(scale, 0, 0, scale, 0, 0);
    context.clearRect(0, 0, size, size);

    const t = still.matches ? 0 : time / 1000;
    const { color } = looks[state.voice];
    const latest = state.levels.at(-1) ?? 0;
    level += (latest - level) * 0.25;
    const center = size / 2;
    const radius = size * 0.3;

    const glow = context.createRadialGradient(center, center, 0, center, center, radius * 1.7);
    glow.addColorStop(0, `${color}26`);
    glow.addColorStop(1, `${color}00`);
    context.fillStyle = glow;
    context.fillRect(0, 0, size, size);

    context.lineCap = "round";
    context.lineWidth = Math.max(1.5, size / 70);
    for (let index = 0; index < ticks; index += 1) {
      const angle = (index / ticks) * Math.PI * 2 - Math.PI / 2;
      let inner = radius;
      let length = size * 0.05;
      let alpha = 0.85;
      switch (state.voice) {
        case "ready":
          inner = radius * (1 + 0.025 * Math.sin(t * 1.3));
          break;
        case "listening": {
          const wave = Math.sin(angle * 3 + t * 4) * 0.5 + Math.sin(angle * 5 - t * 3) * 0.5;
          length += size * 0.11 * level * (0.6 + 0.4 * wave);
          break;
        }
        case "working": {
          const head = (t * 2.4) % (Math.PI * 2);
          const behind = (angle + Math.PI / 2 - head + Math.PI * 4) % (Math.PI * 2);
          alpha = still.matches ? 0.85 : 0.15 + 0.85 * Math.max(0, 1 - behind / 2.6);
          break;
        }
        case "speaking": {
          const pulse = (Math.sin(t * 6) + 1) / 2;
          inner = radius * (1 + 0.05 * pulse);
          length += size * 0.035 * pulse;
          break;
        }
        case "asking":
          alpha = 0.5 + 0.4 * Math.sin(t * 3);
          break;
        case "no mic":
          alpha = 0.45;
          break;
      }
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      context.strokeStyle = color;
      context.globalAlpha = alpha;
      context.beginPath();
      context.moveTo(center + cos * inner, center + sin * inner);
      context.lineTo(center + cos * (inner + length), center + sin * (inner + length));
      context.stroke();
    }
    context.globalAlpha = 1;
    board.draw(time, still.matches);
    if (!still.matches && document.visibilityState === "visible") schedule();
  };

  const schedule = () => {
    if (frame === undefined) frame = requestAnimationFrame(draw);
  };
  document.addEventListener("visibilitychange", schedule);
  still.addEventListener("change", schedule);

  return {
    update(live) {
      const changed = state?.voice !== live.voice || state?.said !== live.said;
      state = live;
      panel.hidden = false;
      board.update(live, performance.now());
      if (changed) {
        const look = looks[live.voice];
        panel.style.setProperty("--live", look.color);
        word.textContent = look.word;
        hint.textContent =
          live.voice === "speaking" && live.said !== undefined ? `“${live.said}”` : look.hint;
      }
      schedule();
    },
  };
}

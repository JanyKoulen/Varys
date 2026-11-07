import type { LiveState } from "../protocol";

/** Each agent keeps a colour of its own, the same as in the terminal view. */
const agentColors = ["#b48cff", "#5aa9ff", "#2de2c4", "#ff7ad9", "#b8ff5a", "#ff9d5a"];
const stateLooks: Record<string, { color: string; word: string }> = {
  working: { color: "#ffb000", word: "working" },
  approval: { color: "#ff3860", word: "needs you" },
  waiting: { color: "#39ff88", word: "your turn" },
  idle: { color: "#39ff88", word: "all good" },
};
const outColor = "#00e5ff";
const backColor = "#39ff88";
/** How long a message takes to travel along its line. */
const travelMs = 1400;
const rowPx = 34;
const minHeightPx = 120;

export function agentColor(name: string): string {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  return agentColors[hash % agentColors.length] ?? agentColors[0] ?? "#b48cff";
}

/**
 * The switchboard beside the ring: a line from Varys to each agent it works with, and a light
 * that runs along it when a message goes out or an answer comes back.
 */
export function createSwitchboard(canvas: HTMLCanvasElement) {
  const context = canvas.getContext("2d");
  let agents: NonNullable<LiveState["agents"]> = [];
  /** When this page first saw each move, so a light runs once, whatever the server's clock. */
  const seen = new Map<string, number>();

  return {
    /** Takes the latest live state; says whether there is anything to draw. */
    update(live: LiveState, now: number): boolean {
      agents = live.agents ?? [];
      const current = new Set<string>();
      for (const move of live.moves ?? []) {
        const key = `${move.at}|${move.agent}|${move.way}`;
        current.add(key);
        if (!seen.has(key)) seen.set(key, now);
      }
      for (const key of seen.keys()) if (!current.has(key)) seen.delete(key);
      canvas.hidden = agents.length === 0;
      canvas.style.height = `${Math.max(minHeightPx, agents.length * rowPx + 16)}px`;
      return agents.length > 0;
    },

    /** Draws one frame; says whether a light is still running. */
    draw(time: number, still: boolean): boolean {
      if (context === null || agents.length === 0) return false;
      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      const scale = Math.min(2, devicePixelRatio || 1);
      if (canvas.width !== Math.round(width * scale)) canvas.width = Math.round(width * scale);
      if (canvas.height !== Math.round(height * scale)) canvas.height = Math.round(height * scale);
      context.setTransform(scale, 0, 0, scale, 0, 0);
      context.clearRect(0, 0, width, height);

      const startX = 2;
      const startY = height / 2;
      const nodeX = Math.min(width * 0.45, 150);
      const top = (height - (agents.length - 1) * rowPx) / 2;
      const nodes = agents.map((agent, index) => ({ agent, x: nodeX, y: top + index * rowPx }));
      const point = (to: { x: number; y: number }, k: number) => {
        // A gentle curve from Varys out to the agent.
        const c1x = startX + (to.x - startX) * 0.5;
        const u = 1 - k;
        return {
          x: u * u * u * startX + 3 * u * u * k * c1x + 3 * u * k * k * c1x + k * k * k * to.x,
          y: u * u * u * startY + 3 * u * u * k * startY + 3 * u * k * k * to.y + k * k * k * to.y,
        };
      };

      context.lineWidth = 1;
      for (const node of nodes) {
        context.strokeStyle = `${agentColor(node.agent.name)}55`;
        context.beginPath();
        context.moveTo(startX, startY);
        context.bezierCurveTo(
          startX + (node.x - startX) * 0.5,
          startY,
          startX + (node.x - startX) * 0.5,
          node.y,
          node.x - 7,
          node.y,
        );
        context.stroke();
      }

      // Where the lines meet: Varys.
      context.fillStyle = outColor;
      context.beginPath();
      context.arc(startX + 3, startY, 3, 0, Math.PI * 2);
      context.fill();

      let running = false;
      for (const [key, since] of seen) {
        const [, name, way] = key.split("|");
        const node = nodes.find((each) => each.agent.name === name);
        const age = time - since;
        if (node === undefined || age > travelMs || age < 0) continue;
        running = true;
        const progress = still ? 1 : age / travelMs;
        const k = way === "out" ? progress : 1 - progress;
        const color = way === "out" ? outColor : backColor;
        for (let trail = 5; trail >= 0; trail -= 1) {
          const back = way === "out" ? k - trail * 0.03 : k + trail * 0.03;
          if (back < 0 || back > 1) continue;
          const at = point(node, back);
          context.globalAlpha = trail === 0 ? 1 : 0.5 * (1 - trail / 6);
          context.fillStyle = color;
          context.beginPath();
          context.arc(at.x, at.y, trail === 0 ? 3.5 : 2.5, 0, Math.PI * 2);
          context.fill();
        }
        context.globalAlpha = 1;
      }

      context.font = "600 13px system-ui, sans-serif";
      context.textBaseline = "middle";
      for (const node of nodes) {
        const color = agentColor(node.agent.name);
        const look = node.agent.state === undefined ? undefined : stateLooks[node.agent.state];
        context.fillStyle = color;
        context.beginPath();
        context.arc(node.x, node.y, 4.5, 0, Math.PI * 2);
        context.fill();
        if (look !== undefined) {
          context.strokeStyle = look.color;
          context.lineWidth = 1.5;
          context.beginPath();
          if (node.agent.state === "working" && !still) {
            const turn = (time / 1000) * 4;
            context.arc(node.x, node.y, 9, turn, turn + 1.8);
          } else {
            context.globalAlpha =
              node.agent.state === "approval" && !still ? 0.5 + 0.5 * Math.sin(time / 250) : 0.8;
            context.arc(node.x, node.y, 9, 0, Math.PI * 2);
          }
          context.stroke();
          context.globalAlpha = 1;
          if (node.agent.state === "working" || node.agent.state === "approval") running = true;
        }
        context.fillStyle = color;
        context.fillText(node.agent.name, node.x + 16, node.y);
        if (look !== undefined) {
          const nameWidth = context.measureText(node.agent.name).width;
          context.font = "12px system-ui, sans-serif";
          context.fillStyle = "#8a93b8";
          context.fillText(look.word, node.x + 22 + nameWidth, node.y);
          context.font = "600 13px system-ui, sans-serif";
        }
      }
      return running;
    },
  };
}

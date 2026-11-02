import { afterEach, describe, expect, it } from "vitest";
import type { AgentScript } from "./agent.js";
import type { LiveBrain } from "./gpt-live.js";
import { createSim, type Sim, type SimOptions } from "./sim.js";
import { speechMs } from "./sounds.js";

// Scenes about the audio call itself: speech reaches the phone's speaker whole, and the
// phone's microphone keeps reaching Varys while Varys talks.

/** About 20 seconds of speech. */
const longAnswer = Array.from(
  { length: 67 },
  (_, i) => ["the", "forecast", "says", "rain", "until", "noon", "then", "sun"][i % 8],
).join(" ");

/** Hands on the weather question only; whatever else it hears, e.g. its own echo, it lets pass. */
const brain: LiveBrain = (heard) =>
  heard.trim() === "what's the weather tomorrow" ? { handOff: true } : {};

/** Claude gives the long answer, which Varys says in its one voice. */
const agent: AgentScript = async () => ({ ok: true, spoken: longAnswer });

describe("audio scenes", () => {
  let sim: Sim | undefined;

  afterEach(async () => {
    await sim?.stop();
    sim = undefined;
  });

  async function start(options: Partial<SimOptions> = {}): Promise<Sim> {
    sim = await createSim({ live: brain, agent, quietSeconds: 60, ...options });
    await sim.user.says("Hey Varys");
    await sim.wait(1500);
    return sim;
  }

  it("a 20 second answer streamed as it is spoken plays without a break", async () => {
    const s = await start();
    await s.user.says("what's the weather tomorrow");
    await s.wait(25_000);

    expect(s.heard()).toEqual(["chime:", `tts: ${longAnswer}`]);
    const answer = s.played.find((entry) => entry.source === "tts");
    expect(answer).toBeDefined();
    expect((answer?.end ?? 0) - (answer?.start ?? 0)).toBeCloseTo(speechMs(longAnswer), -1);
    expect(s.lines.filter((line) => line.includes("ran out of"))).toEqual([]);
    expect(s.overlaps()).toEqual([]);
  });

  it("the user talking over Varys still reaches Varys, whole, through the echo", async () => {
    const s = await start({ echo: true });
    await s.user.says("what's the weather tomorrow");
    await s.wait(3000);
    await s.user.says("hang on is that for Example City");
    await s.wait(25_000);

    // Varys's echo comes through around the user's words; the words arrive in one piece.
    // What the conversation then does with them is up to the conversation, not the call.
    expect(s.microphone.filter((line) => line.startsWith("user: hang on"))).toEqual([
      "user: hang on is that for Example City",
    ]);
    expect(s.microphone).toContain(`tts: ${longAnswer}`);
    expect(s.heard().slice(0, 2)).toEqual(["chime:", `tts: ${longAnswer}`]);
    // Varys turned itself down for the user's words only, not for its own echo.
    expect(s.ducks).toEqual(["down", "up"]);
    expect(s.lines.filter((line) => line.includes("ran out of"))).toEqual([]);
    expect(s.overlaps()).toEqual([]);
  });
});

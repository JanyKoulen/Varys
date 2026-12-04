import { afterEach, describe, expect, it } from "vitest";
import type { AgentScript } from "./agent.js";
import type { LiveBrain } from "./gpt-live.js";
import { createSim, type Sim, type SimOptions } from "./sim.js";

// Scenes with the microphone, camera and speaker picked from different devices, and with
// more than one place.

const unused: LiveBrain = () => ({ say: "GPT-Live should not be talking." });

const agent: AgentScript = async (task, { work }) => {
  await work(1500);
  if (task.kind === "routine") return { ok: true, spoken: "Welcome back." };
  if (/weather/i.test(task.request)) return { ok: true, spoken: "Twelve degrees and dry." };
  return { ok: true, spoken: "Done." };
};

describe("device and place scenes", () => {
  let sim: Sim | undefined;

  afterEach(async () => {
    await sim?.stop();
    sim = undefined;
  });

  async function start(options: Partial<SimOptions> = {}): Promise<Sim> {
    sim = await createSim({ live: unused, agent, voice: "local", ...options });
    return sim;
  }

  it("mic on the phone, speaker in the kitchen: Varys answers in the kitchen only", async () => {
    const s = await start({ devices: [{ id: "kitchen", name: "Kitchen speaker" }] });
    await s.use("speaker", "kitchen");
    await s.user.says("Hey Varys");
    await s.wait(500);
    await s.user.says("what's the weather");
    await s.wait(5000);

    expect(s.tasks.map((task) => task.request)).toEqual(["what's the weather"]);
    expect(s.heard()).toEqual(["chime:", "tts: Twelve degrees and dry."]);
    expect(new Set(s.played.map((entry) => entry.device))).toEqual(new Set(["kitchen"]));
  });

  it("the picked speaker unplugged: Varys answers on the phone, then says why once", async () => {
    const s = await start({ devices: [{ id: "kitchen", name: "Kitchen speaker" }] });
    await s.use("speaker", "kitchen");
    s.unplug("kitchen");
    await s.wait(3 * 60_000);
    await s.user.says("Hey Varys");
    await s.wait(500);
    await s.user.says("what's the weather");
    await s.wait(60_000);

    expect(s.heard()).toEqual([
      "chime:",
      "tts: Twelve degrees and dry.",
      "tone: closing",
      "tts: By the way, I can't reach Kitchen speaker, so I'm talking from here for now. Is it switched on?",
    ]);
    // The next conversation goes on without it.
    await s.user.says("Hey Varys");
    await s.wait(500);
    await s.user.says("what's the weather");
    await s.wait(60_000);
    expect(s.heard().filter((line) => line.includes("By the way"))).toHaveLength(1);
  });

  it("a mistake in config.json: Varys says so after the conversation, and keeps a no", async () => {
    const s = await start({ configMistake: "config.json isn't valid JSON: a comma is missing." });
    await s.user.says("Hey Varys");
    await s.wait(500);
    await s.user.says("what's the weather");
    await s.wait(45_000);
    await s.user.says("no thanks");
    await s.wait(10_000);

    expect(s.heard()).toEqual([
      "chime:",
      "tts: Twelve degrees and dry.",
      "tone: closing",
      "tts: By the way, my settings file has a mistake, so I'm using the settings that worked before. Your coding agent can fix it.",
    ]);
  });

  it("a key OpenAI turned down: Varys says so once, after the first conversation", async () => {
    const problem =
      "By the way, OpenAI turned down my API key, so I'm using the voice on this computer.";
    const s = await start({ voiceProblem: problem });
    for (let i = 0; i < 2; i++) {
      await s.user.says("Hey Varys");
      await s.wait(500);
      await s.user.says("what's the weather");
      await s.wait(45_000);
    }

    expect(s.heard()).toEqual([
      "chime:",
      "tts: Twelve degrees and dry.",
      "tone: closing",
      `tts: ${problem}`,
      "chime:",
      "tts: Twelve degrees and dry.",
      "tone: closing",
    ]);
  });

  it("talking near a device that isn't the microphone doesn't reach Varys", async () => {
    const s = await start({ devices: [{ id: "kitchen", name: "Kitchen speaker" }] });
    await s.user.says("Hey Varys", "kitchen");
    await s.wait(500);
    await s.user.says("what's the weather", "kitchen");
    await s.wait(5000);

    expect(s.tasks).toEqual([]);
    expect(s.played).toEqual([]);
  });

  it("two places hear only their own microphones and answer on their own speakers", async () => {
    const s = await start({
      devices: [{ id: "garage", name: "Garage webcam" }],
      places: {
        desk: { devices: ["Phone"], folders: "all" },
        garage: { devices: ["Garage webcam"], folders: "all" },
      },
    });
    await s.user.says("Hey Varys", "garage");
    await s.wait(500);
    await s.user.says("what's the weather", "garage");
    await s.wait(5000);
    // No conversation is open at the desk: Varys asks there before doing anything.
    await s.user.says("turn on the lights");
    await s.wait(5000);

    expect(s.tasks.map((task) => task.request)).toEqual(["what's the weather"]);
    expect(s.played.filter((entry) => entry.device === "phone").map((entry) => entry.text)).toEqual(
      ["Was that for me?"],
    );
    expect(s.played.filter((entry) => entry.device === "garage").length).toBeGreaterThan(0);
    expect(s.lines.some((line) => line.includes("conversation started on garage"))).toBe(true);
  });

  it("a place's routine runs only for what happens there", async () => {
    const walkIn = (place: string) =>
      `---\non: person_entered\nplace: ${place}\n---\nWelcome me to the ${place}.\n`;
    const s = await start({
      devices: [{ id: "garage", name: "Garage webcam" }],
      places: {
        desk: { devices: ["Phone"], folders: "all" },
        garage: { devices: ["Garage webcam"], folders: "all" },
      },
      routines: { "garage-walk-in": walkIn("garage"), "desk-walk-in": walkIn("desk") },
    });
    // The phone's camera is at the desk.
    s.camera.personEntered();
    // The run writes its prompt to disk, which takes real time between steps of the fake clock.
    await s.waitWhileReading(10_000, () => s.heard().length === 0);
    expect(s.tasks.map((task) => /Welcome me to the (\w+)/.exec(task.prompt)?.[1])).toEqual([
      "desk",
    ]);
    expect(s.heard()).toEqual(["tts: Welcome back."]);
    expect(new Set(s.played.map((entry) => entry.device))).toEqual(new Set(["phone"]));
  });

  it("'use the Mac camera' switches the camera at once, without the agent", async () => {
    const s = await start({ devices: [{ id: "computer", name: "This computer" }] });
    expect(s.places.device("home", "camera")?.name).toBe("Phone");
    await s.user.says("Hey Varys");
    await s.wait(500);
    await s.user.says("use the Mac camera");
    await s.wait(3000);

    expect(s.tasks).toEqual([]);
    expect(s.heard()).toEqual(["chime:", "tts: Using the camera of This computer."]);
    expect(s.places.device("home", "camera")?.name).toBe("This computer");
    // The microphone stays where it was.
    expect(s.places.device("home", "microphone")?.name).toBe("Phone");
  });
});

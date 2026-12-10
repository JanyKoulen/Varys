import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFillers, type FillerParts } from "../../src/conversation/fillers.js";
import type { Turn } from "../../src/conversation/turn-taker.js";
import { type FakeSpeech, fakeSpeech } from "./speech-fixture.js";

function turn(overrides: Partial<Turn> = {}): Turn {
  return {
    text: "make an issue for the login bug",
    startedAt: Date.now(),
    lastWordsAt: Date.now(),
    reply: "",
    acked: false,
    handedOn: true,
    fate: "taken",
    vouched: false,
    ...overrides,
  };
}

function setup(overrides: Partial<FillerParts> = {}) {
  const state = { speaking: false, lastCloseAt: undefined as number | undefined };
  const said: FakeSpeech[] = [];
  const details: string[] = [];
  const logs: string[] = [];
  const fillers = createFillers({
    startSpeech: () => {
      const speech = fakeSpeech();
      said.push(speech);
      return speech;
    },
    open: () => true,
    speaking: () => state.speaking,
    lastCloseAt: () => state.lastCloseAt,
    canTell: () => true,
    onLiveFiller: () => {},
    detail: (line) => details.push(line),
    log: (line) => logs.push(line),
    now: Date.now,
    ...overrides,
  });
  return { fillers, state, said, details, logs, texts: () => said.map((speech) => speech.text) };
}

describe("the live voice's fillers", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("says the live voice's filler about a turn Varys took, in Varys's voice", () => {
    const { fillers, texts } = setup();
    const taken = turn();
    fillers.liveSaid("On it.", taken);
    expect(texts()).toEqual(["On it."]);
    expect(taken.acked).toBe(true);
    expect(fillers.ackedAt).toBe(Date.now());
  });

  it("plays the heard sound in place of the filler's words, where there is one", () => {
    let sounds = 0;
    const { fillers, texts, details } = setup({ heard: () => (sounds += 1) });
    const taken = turn();
    fillers.liveSaid("On it.", taken);
    expect(texts()).toEqual([]);
    expect(sounds).toBe(1);
    expect(taken.acked).toBe(true);
    expect(fillers.ackedAt).toBe(Date.now());
    expect(details).toEqual([`played the heard sound for the live voice's "On it."`]);
    // Varys's own "On it." too.
    expect(fillers.heardBySound()).toBe(true);
    expect(sounds).toBe(2);
    expect(setup().fillers.heardBySound()).toBe(false);
  });

  it("lets go of anything else the live voice says: Claude gives the answer", () => {
    const { fillers, texts, details } = setup();
    fillers.liveSaid("The capital of France is Paris.", turn());
    expect(texts()).toEqual([]);
    expect(details).toEqual([
      `dropped the live voice's "The capital of France is Paris.": the agent gives the answer`,
    ]);
  });

  it("holds a filler until Varys takes the turn, and forgets it if the user goes on", async () => {
    const open = setup();
    const going = turn({ fate: undefined });
    open.fillers.liveSaid("On it.", going);
    await vi.advanceTimersByTimeAsync(500);
    expect(open.texts()).toEqual([]);
    going.fate = "taken";
    open.fillers.release();
    expect(open.texts()).toEqual(["On it."]);

    // Unsaid, it answered nothing: what the user says next still belongs to their turn.
    const dropped = setup();
    const letGo = turn({ fate: undefined, reply: "On it." });
    dropped.fillers.liveSaid("On it.", letGo);
    dropped.fillers.userSaid("and the other one");
    expect(letGo.reply).toBe("");
    expect(dropped.texts()).toEqual([]);
  });

  it("waits for a filler said in pieces to be complete", async () => {
    const { fillers, texts } = setup();
    fillers.liveSaid("On", turn());
    fillers.liveSaid(" it", undefined);
    expect(texts()).toEqual([]);
    await vi.advanceTimersByTimeAsync(800);
    expect(texts()).toEqual(["On it"]);
  });

  it("waits for the user to stop talking, and drops the filler once they go on", async () => {
    const { fillers, state, texts, details } = setup();
    state.lastCloseAt = Date.now();
    fillers.liveSaid("On it.", turn());
    await vi.advanceTimersByTimeAsync(500);
    expect(texts()).toEqual([]);
    fillers.userSaid("and also");
    expect(texts()).toEqual([]);
    expect(details).toEqual([`dropped the live voice's "On it.": the user went on talking`]);
  });

  it("says one filler per request", () => {
    const { fillers, texts } = setup();
    fillers.acknowledged(fakeSpeech());
    fillers.liveSaid("On it.", turn({ startedAt: Date.now() - 1000 }));
    expect(texts()).toEqual([]);
  });

  it("keeps the live voice quiet once Varys says something itself, until the user speaks", () => {
    const { fillers, details } = setup();
    fillers.hush();
    expect(fillers.quiet()).toBe(true);
    expect(fillers.quiet()).toBe(true);
    expect(details).toEqual(["the live voice started talking on its own, kept it quiet"]);
    fillers.userSaid("what about tomorrow");
    expect(fillers.quiet()).toBe(false);
  });

  it("drops a filler that hasn't played once Claude's answer is ready", () => {
    const unplayed = setup();
    unplayed.fillers.liveSaid("On it.", turn());
    unplayed.fillers.answerReady();
    expect(unplayed.said[0]?.stopped).toBe(true);
    expect(unplayed.details).toEqual([`dropped "On it.": the agent's answer is ready`]);

    const playing = setup();
    playing.fillers.liveSaid("On it.", turn());
    playing.said[0]?.play();
    playing.fillers.answerReady();
    expect(playing.said[0]?.stopped).toBe(false);
  });

  it("stops its filler when the user says stop over it, not for an okay", () => {
    const { fillers, state, said, logs } = setup();
    fillers.liveSaid("On it.", turn());
    state.speaking = true;
    state.lastCloseAt = Date.now();
    fillers.userSaid("okay");
    expect(said[0]?.stopped).toBe(false);
    fillers.userSaid("stop");
    expect(said[0]?.stopped).toBe(true);
    expect(logs).toEqual(["the user talked over Varys, so it stopped talking"]);
  });

  it("lets a stop from across the room go, when the microphone can tell", () => {
    const { fillers, state, said } = setup();
    fillers.liveSaid("On it.", turn());
    state.speaking = true;
    fillers.userSaid("stop");
    expect(said[0]?.stopped).toBe(false);
  });
});

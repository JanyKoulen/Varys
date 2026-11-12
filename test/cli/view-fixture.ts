import type { ViewState } from "../../src/control/control-protocol.js";

/** An evening at the desk: three sessions, two tasks Varys started, routines and a conversation. */
export const viewNow = new Date(2026, 9, 23, 18, 30, 0).getTime();
const minute = 60_000;

export const viewState: ViewState = {
  place: { id: "home", name: "desk" },
  voice: "listening",
  levels: [0.05, 0.2, 0.45, 0.8, 0.6, 0.9, 0.4, 0.25, 0.5, 0.3, 0.1, 0.05],
  places: [
    {
      id: "home",
      name: "desk",
      devices: {
        microphone: { name: "MacBook", on: true },
        camera: { name: "iPhone", on: true },
        speaker: { name: "MacBook", on: true },
      },
    },
    {
      id: "kitchen",
      name: "kitchen",
      devices: { microphone: { name: "iPad", on: false }, speaker: { name: "iPad", on: false } },
    },
  ],
  consoleUrl: "https://192.168.1.20:8443",
  tokensToday: 41_200,
  eye: {
    camera: "iPhone",
    width: 32,
    height: 16,
    pixels: Array.from(
      { length: 32 * 16 },
      (_, index) => ((index % 32) * 8 + Math.floor(index / 32) * 4) % 256,
    ),
    at: viewNow - 1000,
  },
  devices: { microphone: "MacBook", camera: "iPhone", speaker: "MacBook" },
  sessions: [
    {
      id: "s1",
      sessionId: "sess-game",
      name: "game",
      folder: "/Users/alex/code/my-game",
      state: "working",
      note: "adding the pause menu",
      harness: "claude-code",
      lastActive: viewNow - 2 * minute,
    },
    {
      id: "s2",
      sessionId: "sess-backend",
      name: "backend",
      folder: "/Users/alex/code/api",
      state: "approval",
      note: "allow git push? (asked out loud)",
      harness: "claude-code",
      lastActive: viewNow - 10_000,
    },
    {
      id: "s3",
      sessionId: "sess-frontend",
      name: "frontend",
      folder: "/Users/alex/code/web",
      state: "idle",
      note: "fixed the login form",
      harness: "claude-code",
      lastActive: viewNow - 12 * minute,
    },
    {
      id: "s4",
      sessionId: "sess-varys",
      name: "varys",
      folder: "/Users/alex/code/Varys",
      state: "ended",
      note: "voice rethink",
      harness: "claude-code",
      lastActive: viewNow - 180 * minute,
    },
  ],
  tasks: [
    {
      title: "play something calm",
      folder: "/Users/alex/Varys General",
      state: "working",
      note: "calm piano on Spotify",
      since: viewNow - 5 * minute,
      at: viewNow - 5 * minute,
    },
    {
      title: "check the PR on my site",
      folder: "/Users/alex/code/personal-website",
      sessionId: "s-site",
      harness: "claude-code",
      state: "done",
      note: "The PR is green and ready to merge.",
      since: viewNow - 42 * minute,
      at: viewNow - 40 * minute,
    },
  ],
  routines: [
    {
      name: "walk-in",
      when: "when you come in",
      enabled: true,
      lastRun: { at: new Date(2026, 9, 23, 18, 2).getTime(), state: "done" },
    },
    {
      name: "good-night",
      when: "every day at 23:00",
      enabled: true,
      nextRun: new Date(2026, 9, 23, 23, 0).getTime(),
    },
  ],
  conversation: [
    { at: viewNow - 30_000, who: "you", text: "tell the game the jump feels floaty" },
    {
      at: viewNow - 29_000,
      who: "varys",
      text: "the jump feels floaty",
      kind: "sent",
      to: "game",
    },
    {
      at: viewNow - 20_000,
      who: "varys",
      text: "play something calm",
      kind: "started",
      to: "claude",
    },
    { at: viewNow - 15_000, who: "varys", text: "Push the fix to main?", kind: "asked" },
    { at: viewNow - 12_000, who: "varys", text: "Sent to the game." },
    {
      at: viewNow - 5_000,
      who: "game",
      text: "Got it, lowering the jump gravity and trying again. I'll tell you when it's ready to play.",
    },
  ],
  log: [
    { at: new Date(viewNow - 60_000).toISOString(), text: "heard Hey Varys on desk, listening…" },
  ],
};

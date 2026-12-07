import { describe, expect, it } from "vitest";
import { parseUseRequest } from "../../src/server/use-request.js";

describe("parseUseRequest", () => {
  it.each([
    ["use the phone camera", { role: "camera", device: "phone", named: true }],
    ["Switch to the kitchen speaker.", { role: "speaker", device: "kitchen", named: true }],
    ["use the microphone on my Mac", { role: "microphone", device: "mac", named: true }],
    ["Hey Varys, use my iPhone mic please", { role: "microphone", device: "iphone", named: true }],
    ["Speak from the TV.", { role: "speaker", device: "tv", named: false }],
    ["talk to me through the kitchen speaker", { role: "speaker", device: "kitchen", named: true }],
    ["Varys, answer on my phone from now on", { role: "speaker", device: "phone", named: false }],
    ["speak from the computer again", { role: "speaker", device: "computer", named: false }],
    [
      "listen through the garage phone",
      { role: "microphone", device: "garage phone", named: false },
    ],
  ])("understands %j", (text, request) => {
    expect(parseUseRequest(text)).toEqual(request);
  });

  it.each([
    "use the phone",
    "play some music on the speaker",
    "what's the camera showing",
    "talk about the weather",
    "listen to the radio",
  ])("leaves %j to the agent", (text) => {
    expect(parseUseRequest(text)).toBeUndefined();
  });
});

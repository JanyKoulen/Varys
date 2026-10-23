import { describe, expect, it } from "vitest";
import { consoleClientMessage } from "../../src/console/protocol.js";
import { sensorClientMessage, sensorUpdateMessage } from "../../src/sensors/protocol.js";

const token = "a".repeat(43);

describe("sensor client messages", () => {
  it("accept pair and hello", () => {
    expect(
      sensorClientMessage.safeParse({ type: "pair", pairingToken: token, name: " Kitchen " }).data,
    ).toEqual({ type: "pair", pairingToken: token, name: "Kitchen" });
    expect(sensorClientMessage.safeParse({ type: "hello", deviceToken: token }).success).toBe(true);
  });

  it.each([
    { type: "pair", pairingToken: token, name: "" },
    { type: "pair", pairingToken: token, name: "x".repeat(41) },
    { type: "pair", pairingToken: token, name: "bad\u0007name" },
    { type: "pair", pairingToken: "short", name: "Phone" },
    { type: "hello", deviceToken: `${"a".repeat(42)}!` },
    { type: "hello" },
    { type: "other" },
    "hello",
    null,
  ])("reject %j", (message) => {
    expect(sensorClientMessage.safeParse(message).success).toBe(false);
  });
});

describe("sensor update messages", () => {
  it("accept status, call offers and audio gap reports", () => {
    for (const message of [
      { type: "status", camera: true, microphone: false },
      { type: "call-offer", callId: 3, sdp: "v=0" },
      { type: "audio-gaps", events: 2, ms: 120 },
    ]) {
      expect(sensorUpdateMessage.safeParse(message).success).toBe(true);
    }
  });

  it.each([
    { type: "call-offer", callId: 1, sdp: "" },
    { type: "call-offer", callId: 1, sdp: "x".repeat(20_001) },
    { type: "call-offer", callId: -1, sdp: "v=0" },
    { type: "audio-gaps", events: 1.5, ms: 0 },
    { type: "played", streamId: 1 },
  ])("reject %j", (message) => {
    expect(sensorUpdateMessage.safeParse(message).success).toBe(false);
  });
});

describe("console client messages", () => {
  it("accept known requests only", () => {
    expect(consoleClientMessage.safeParse({ type: "create-pairing" }).success).toBe(true);
    expect(consoleClientMessage.safeParse({ type: "revoke", deviceId: "abc" }).success).toBe(true);
    expect(consoleClientMessage.safeParse({ type: "revoke", deviceId: "" }).success).toBe(false);
    expect(consoleClientMessage.safeParse({ type: "delete-everything" }).success).toBe(false);
  });
});

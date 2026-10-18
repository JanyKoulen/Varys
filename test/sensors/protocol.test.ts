import { describe, expect, it } from "vitest";
import { consoleClientMessage } from "../../src/console/protocol.js";
import { sensorClientMessage } from "../../src/sensors/protocol.js";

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

describe("console client messages", () => {
  it("accept known requests only", () => {
    expect(consoleClientMessage.safeParse({ type: "create-pairing" }).success).toBe(true);
    expect(consoleClientMessage.safeParse({ type: "revoke", deviceId: "abc" }).success).toBe(true);
    expect(consoleClientMessage.safeParse({ type: "revoke", deviceId: "" }).success).toBe(false);
    expect(consoleClientMessage.safeParse({ type: "delete-everything" }).success).toBe(false);
  });
});

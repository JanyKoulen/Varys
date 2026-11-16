import { describe, expect, it } from "vitest";
import {
  castNamespaces,
  createCastReader,
  decodeCastMessage,
  encodeCastMessage,
} from "../../src/sensors/cast-protocol.js";

const message = {
  sourceId: "sender-varys",
  destinationId: "receiver-0",
  namespace: castNamespaces.receiver,
  data: JSON.stringify({ type: "LAUNCH", appId: "CC1AD845", requestId: 1, note: "é".repeat(100) }),
};

describe("cast protocol", () => {
  it("writes a message as the speaker reads it, length first", () => {
    const wire = encodeCastMessage(message);
    expect(wire.readUInt32BE(0)).toBe(wire.length - 4);
    // protocol_version 0, then the source id as field 2
    expect([...wire.subarray(4, 8)]).toEqual([0x08, 0x00, 0x12, "sender-varys".length]);
    expect(decodeCastMessage(wire.subarray(4))).toEqual(message);
  });

  it("splits what arrives into messages, however it is cut", () => {
    const got: string[] = [];
    const read = createCastReader((each) => got.push(each.data));
    const wire = Buffer.concat([encodeCastMessage(message), encodeCastMessage(message)]);
    read(wire.subarray(0, 3));
    read(wire.subarray(3, 120));
    read(wire.subarray(120));
    expect(got).toEqual([message.data, message.data]);
  });

  it("gives up on a stream that isn't Cast", () => {
    const read = createCastReader(() => {});
    expect(() => read(Buffer.from("HTTP/1.1 400 Bad Request\r\n"))).toThrow("isn't Cast");
  });

  it("skips a message without text, or one it can't read", () => {
    expect(decodeCastMessage(Buffer.from([0x08, 0x00]))).toBeUndefined();
    expect(decodeCastMessage(Buffer.from([0x32, 0x40, 0x41]))).toBeUndefined();
  });
});

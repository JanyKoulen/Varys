import { describe, expect, it } from "vitest";
import { castQuery, parseCastAnswer } from "../../src/sensors/cast-discovery.js";
import { namedApart } from "../../src/sensors/protocol.js";

function name(text: string): number[] {
  return [...text.split(".").flatMap((label) => [label.length, ...Buffer.from(label)]), 0];
}

function record(owner: number[], type: number, data: number[]): number[] {
  return [...owner, 0, type, 0x80, 1, 0, 0, 0, 120, data.length >> 8, data.length & 0xff, ...data];
}

function txt(entries: string[]): number[] {
  return entries.flatMap((entry) => [Buffer.byteLength(entry), ...Buffer.from(entry)]);
}

/** A Google Home's answer: the pointer, then its service, text and address records. */
function answer(friendly: string, more = ["md=Google Home"]): Buffer {
  const header = [0, 0, 0x84, 0, 0, 0, 0, 1, 0, 0, 0, 3];
  // The service name sits at byte 12, so later names can point back to it (0xc00c).
  const service = name("_googlecast._tcp.local");
  const instanceLabel = "Google-Home-0f1e2d";
  const instance = [instanceLabel.length, ...Buffer.from(instanceLabel), 0xc0, 12];
  const ptr = record(service, 12, instance);
  const instanceAt = 12 + service.length + 10;
  const pointer = [0xc0, instanceAt];
  const host = name("0f1e2d.local");
  const srv = record(pointer, 33, [0, 0, 0, 0, 0x1f, 0x49, ...host]);
  const text = record(pointer, 16, txt(["id=0f1e2d", `fn=${friendly}`, ...more]));
  const a = record(name("0f1e2d.local"), 1, [192, 168, 1, 42]);
  return Buffer.from([...header, ...ptr, ...srv, ...text, ...a]);
}

describe("cast discovery", () => {
  it("asks for Cast devices", () => {
    const query = castQuery();
    expect(query.readUInt16BE(4)).toBe(1);
    expect(query.includes(Buffer.from("_googlecast"))).toBe(true);
  });

  it("reads a speaker's name, address and port from its answer", () => {
    expect(parseCastAnswer(answer("Living Room speaker"))).toEqual([
      {
        name: "Living Room speaker",
        address: "192.168.1.42",
        port: 8009,
        id: "0f1e2d",
        model: "Google Home",
      },
    ]);
  });

  it("says what a device is: a TV when it has a screen, else its model", () => {
    const model = (more: string[]) => parseCastAnswer(answer("Den", more))[0]?.model;
    expect(model(["md=Example TV", "ca=5"])).toBe("TV");
    expect(model(["md=Google Home Mini", "ca=199172"])).toBe("Google Home Mini");
    expect(model([])).toBeUndefined();
  });

  it("cleans the name a device on the network gives itself, as it is shown and said", () => {
    expect(parseCastAnswer(answer("Kitchen\u001b[2J  speaker\u0007"))).toEqual([
      {
        name: "Kitchen[2J speaker",
        address: "192.168.1.42",
        port: 8009,
        id: "0f1e2d",
        model: "Google Home",
      },
    ]);
    expect(parseCastAnswer(answer("\u0000\u0001"))).toEqual([]);
    expect(parseCastAnswer(answer("x".repeat(100)))[0]?.name).toHaveLength(40);
  });

  it("names two speakers with the same name apart, the same way each time", () => {
    const kitchen = (id: string) => ({ name: "Kitchen speaker", address: id, port: 8009, id });
    const named = namedApart([
      kitchen("b"),
      { ...kitchen("x"), name: "Kitchen speaker 2" },
      kitchen("a"),
    ]);
    expect(named.map(({ name, id }) => `${id} ${name}`)).toEqual([
      "b Kitchen speaker 3",
      "x Kitchen speaker 2",
      "a Kitchen speaker",
    ]);
    expect(namedApart([kitchen("a")])).toEqual([kitchen("a")]);
  });

  it("finds nothing in an answer it can't read", () => {
    expect(parseCastAnswer(Buffer.from([1, 2, 3]))).toEqual([]);
    expect(parseCastAnswer(answer("Kitchen").subarray(0, 60))).toEqual([]);
  });
});

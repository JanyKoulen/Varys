import { describe, expect, it } from "vitest";
import { createRoomSound } from "../../src/conversation/room-sound.js";
import type { Hearing } from "../../src/voice/hearing.js";

function setup() {
  let clock = 0;
  let userAt: number | undefined;
  const changes: boolean[] = [];
  const room = createRoomSound({
    quieter: (_deviceId, on) => changes.push(on),
    now: () => clock,
  });
  const hearing = { lastUserAt: () => userAt } as Hearing;
  return {
    room,
    changes,
    /** Time goes by with the microphone sending, the user's voice heard or not. */
    pass(ms: number, user = false) {
      for (let at = 0; at < ms; at += 100) {
        clock += 100;
        if (user) userAt = clock;
        room.heard("mac", hearing);
      }
    },
  };
}

describe("room sound", () => {
  it("turns the music down when the user may be talking, and back up once they're done", () => {
    const { room, changes, pass } = setup();
    room.mayTalk("mac", false);
    expect(changes).toEqual([true]);
    pass(4000, true);
    expect(changes).toEqual([true]);
    pass(4900);
    expect(changes).toEqual([true]);
    pass(200);
    expect(changes).toEqual([true, false]);
  });

  it("asks once while it is down", () => {
    const { room, changes } = setup();
    room.mayTalk("mac", false);
    room.mayTalk("mac", false);
    room.mayTalk("mac", true);
    expect(changes).toEqual([true]);
  });

  it("goes back up after a minute, whatever the user does", () => {
    const { room, changes, pass } = setup();
    room.mayTalk("mac", true);
    pass(59_000, true);
    expect(changes).toEqual([true]);
    pass(1000, true);
    expect(changes).toEqual([true, false]);
  });

  it("waits longer each time it came to nothing, such as the user singing along", () => {
    const { room, changes, pass } = setup();
    room.mayTalk("mac", false);
    pass(6000);
    expect(changes).toEqual([true, false]);
    // For a minute, a voice over the music doesn't turn it down again; "Hey Varys" does.
    pass(30_000);
    room.mayTalk("mac", false);
    expect(changes).toEqual([true, false]);
    pass(31_000);
    room.mayTalk("mac", false);
    expect(changes).toEqual([true, false, true]);
    pass(6000);
    // Twice nothing: two minutes now.
    pass(90_000);
    room.mayTalk("mac", false);
    expect(changes).toEqual([true, false, true, false]);
    room.mayTalk("mac", true);
    expect(changes).toEqual([true, false, true, false, true]);
  });

  it("turns it down again at once after a time that was for Varys", () => {
    const { room, changes, pass } = setup();
    room.mayTalk("mac", false);
    room.opened("mac");
    pass(6000);
    room.mayTalk("mac", false);
    expect(changes).toEqual([true, false, true]);
  });

  it("goes back up when the device goes away", () => {
    const { room, changes } = setup();
    room.mayTalk("mac", false);
    room.forget("mac");
    expect(changes).toEqual([true, false]);
  });
});

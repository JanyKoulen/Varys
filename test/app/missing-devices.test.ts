import { describe, expect, it } from "vitest";
import { createMissingDevices } from "../../src/app/missing-devices.js";
import type { PlaceState, PoolDevice } from "../../src/server/places.js";

const mini: PoolDevice = { id: "cast-mini", name: "Hall speaker", namedByDevice: true };
const computer: PoolDevice = { id: "mac-audio", name: "This computer" };

/** A home with the Mini picked as its speaker, and the devices that are on now. */
function home(chosen: PlaceState["chosen"] = { speaker: "Hall speaker" }) {
  let on: PoolDevice[] = [computer, mini];
  const state = (): PlaceState => ({
    id: "home",
    name: "Home",
    chosen,
    using: { speaker: on.includes(mini) ? mini : computer, microphone: computer },
    options: {
      microphone: on.filter((device) => device !== mini),
      camera: [],
      speaker: on,
    },
  });
  return {
    set(devices: PoolDevice[]) {
      on = devices;
    },
    places: { list: () => [state()] },
  };
}

function varys(places: ReturnType<typeof home>["places"]) {
  let time = Date.UTC(2026, 11, 1, 12);
  const said: string[] = [];
  const logged: string[] = [];
  const missing = createMissingDevices({
    places,
    say: async (text) => {
      said.push(text);
    },
    log: (line) => logged.push(line),
    now: () => time,
  });
  return {
    missing,
    said,
    logged,
    pass(ms: number) {
      time += ms;
      missing.look();
    },
  };
}

describe("missing devices", () => {
  it("says once, after a conversation, that the picked speaker can't be reached", async () => {
    const place = home();
    const { missing, said, pass } = varys(place.places);
    missing.look();
    place.set([computer]);
    pass(30_000);
    // Gone only half a minute: it may be restarting.
    expect(await missing.afterConversation("mac-audio")).toBe(false);
    pass(2 * 60_000);
    expect(await missing.afterConversation("mac-audio")).toBe(true);
    expect(said).toEqual([
      "By the way, I can't reach Hall speaker, so I'm talking from here for now. Is it switched on?",
    ]);
    // Not again for the same loss.
    pass(60_000);
    expect(await missing.afterConversation("mac-audio")).toBe(false);
    expect(said).toHaveLength(1);
  });

  it("says nothing while the picked speaker is there, or nothing is picked", async () => {
    const place = home();
    const { missing, said, pass } = varys(place.places);
    pass(10 * 60_000);
    expect(await missing.afterConversation("mac-audio")).toBe(false);

    const automatic = home({});
    automatic.set([computer]);
    const other = varys(automatic.places);
    other.pass(10 * 60_000);
    expect(await other.missing.afterConversation("mac-audio")).toBe(false);
    expect([...said, ...other.said]).toEqual([]);
  });

  it("logs that it is back, and tells again of a later loss only after half a day", async () => {
    const place = home();
    const { missing, said, logged, pass } = varys(place.places);
    place.set([computer]);
    pass(0);
    pass(3 * 60_000);
    await missing.afterConversation("mac-audio");
    place.set([computer, mini]);
    pass(30_000);
    expect(logged).toContain("Hall speaker is back");
    // Gone again an hour later: already told today.
    pass(60 * 60_000);
    place.set([computer]);
    pass(0);
    pass(3 * 60_000);
    expect(await missing.afterConversation("mac-audio")).toBe(false);
    // Gone again the next day: told again.
    place.set([computer, mini]);
    pass(30_000);
    pass(13 * 60 * 60_000);
    place.set([computer]);
    pass(0);
    pass(3 * 60_000);
    expect(await missing.afterConversation("mac-audio")).toBe(true);
    expect(said).toHaveLength(2);
  });

  it("names a microphone and a camera by what Varys can't do without them", async () => {
    const place = home({ microphone: "Ann's phone", camera: "Porch camera" });
    const { missing, said, pass } = varys(place.places);
    pass(0);
    pass(3 * 60_000);
    expect(await missing.afterConversation("mac-audio")).toBe(true);
    expect(await missing.afterConversation("mac-audio")).toBe(true);
    expect(said).toEqual([
      "By the way, I can't hear through Ann's phone, so I'm listening from here for now. Is it switched on?",
      "By the way, I can't see through Porch camera right now. Is it switched on?",
    ]);
  });

  it("calls a device it never saw by what it is, not by its id", async () => {
    const place = home({ speaker: "cast-0123456789abcdef0123456789abcdef" });
    const { missing, said, pass } = varys(place.places);
    place.set([computer]);
    pass(0);
    pass(3 * 60_000);
    await missing.afterConversation("mac-audio");
    expect(said[0]).toContain("I can't reach the speaker you picked");
  });

  it("keeps the name a device had when it was last seen", async () => {
    const place = home({ speaker: "cast-mini" });
    const { missing, said, pass } = varys(place.places);
    pass(0);
    place.set([computer]);
    pass(0);
    pass(3 * 60_000);
    await missing.afterConversation("mac-audio");
    expect(said[0]).toContain("I can't reach Hall speaker");
  });
});

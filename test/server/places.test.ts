import { afterEach, describe, expect, it } from "vitest";
import { createSensorHub } from "../../src/sensors/hub.js";
import {
  createPlaces,
  matchDevice,
  type PlaceSettings,
  type PlacesOptions,
  type PoolDevice,
} from "../../src/server/places.js";
import { useByVoice } from "../../src/server/use-request.js";
import { whereaboutsStaleMs } from "../../src/server/whereabouts.js";
import { createFakePeer } from "../sensors/fake-peer.js";

const computer = { id: "computer", name: "This computer" };
const phone = { id: "p1", name: "Sam's iPhone" };
const webcam = { id: "w1", name: "Garage webcam" };

/**
 * The calls' players, each on a timer that runs until its call closes. Stopped after each test:
 * left running in a worker the test files share, they slow down every file after this one.
 */
const players = new Set<ReturnType<typeof setInterval>>();
afterEach(() => {
  for (const player of players) clearInterval(player);
  players.clear();
});

/** The real sensor hub with devices whose calls play faster than real time. */
function pool(devices: PoolDevice[] = [computer, phone, webcam]) {
  const hub = createSensorHub();
  const played: string[] = [];
  const attached = new Map<string, ReturnType<typeof hub.attach>>();
  const connect = (id: string, status = { camera: true, microphone: true }) => {
    const sensor = hub.attach(id, { sendJson() {} });
    sensor.status(status);
    const peer = createFakePeer();
    sensor.call(peer);
    const call = setInterval(() => {
      if (peer.closed) clearInterval(call);
      else if (peer.pull(10).some((value) => value !== 0)) played.push(id);
    }, 2);
    call.unref();
    players.add(call);
    attached.set(id, sensor);
    // The device's microphone hears `value` for 100 ms.
    const audio = (value: number) => peer.hear(new Int16Array(4800).fill(value));
    return { ...sensor, audio, peer };
  };
  const saved: unknown[] = [];
  const logs: string[] = [];
  const open = (
    places: Record<string, PlaceSettings> = {},
    preferred?: (role: "microphone" | "camera" | "speaker") => string | undefined,
    more: Partial<PlacesOptions> = {},
  ) => {
    const created = createPlaces({
      places,
      ...(preferred === undefined ? {} : { preferred }),
      devices: () => devices,
      status: (id) => hub.status(id),
      calling: (id) => hub.calling(id),
      inHand: (id) => hub.inHand(id),
      roomSpeaker: (id) => hub.playsLines(id),
      frames: hub.frameSource,
      speakers: hub.audioSink,
      microphones: hub.audioSource,
      speaking: hub.speaking,
      frameStats: (id) => hub.frameStats(id),
      save: async (...pick) => {
        saved.push(pick);
      },
      log: (line) => logs.push(line),
      ...more,
    });
    hub.onChange(() => created.refresh());
    // A phone the user touches is where they are.
    hub.onInUse((id) => created.userAt(id));
    return created;
  };
  return { hub, played, connect, attached, open, saved, logs };
}

async function* speech() {
  yield { sampleRate: 24_000, channels: 1, samples: new Int16Array(2400).fill(1000) };
}

describe("places", () => {
  it("keeps a device that names itself by its id, and follows it when it is renamed", async () => {
    const mini = { id: "cast-0f1e2d", name: "TV speaker", namedByDevice: true };
    const devices: PoolDevice[] = [computer, mini];
    const { connect, open, saved } = pool(devices);
    connect("cast-0f1e2d", { camera: false, microphone: false });
    const places = open({ home: { devices: "all", folders: "all", speaker: "TV speaker" } });
    expect(places.device("home", "speaker")?.id).toBe("cast-0f1e2d");
    // Varys learns the speaker's id, then the speaker is renamed in its own app.
    places.keepById("cast-0f1e2d", ["TV speaker", "cast-tv-speaker"]);
    mini.name = "Hall Mini";
    places.refresh();
    expect(places.device("home", "speaker")?.name).toBe("Hall Mini");
    expect(places.list()[0]?.chosen.speaker).toBe("Hall Mini");
    await places.choose("speaker", "hall mini");
    expect(saved).toEqual([["home", "speaker", "cast-0f1e2d"]]);
  });

  it("speaks elsewhere while the chosen speaker plays something else, and turns that down too", () => {
    const mac = { id: "mac-audio", name: "Mac speakers and mic" };
    const livingRoom = { id: "cast-living-room-speaker", name: "Living room speaker" };
    const { connect, hub, open } = pool([mac, livingRoom]);
    connect("mac-audio", { camera: false, microphone: true });
    hub
      .attach("cast-living-room-speaker", { sendJson() {} }, { camera: false, microphone: false })
      .player({ play: async () => {} });
    const busy = new Set(["cast-living-room-speaker"]);
    const quieter: string[] = [];
    const places = open(
      { home: { devices: "all", folders: "all", speaker: "Living room speaker" } },
      (role) => (role === "camera" ? undefined : "mac-audio"),
      {
        busy: (id) => busy.has(id),
        speaking: { ...hub.speaking, quieter: (id, on) => quieter.push(`${id} ${on}`) },
      },
    );
    expect(places.device("home", "speaker")).toEqual(mac);
    // So the view, `varys status` and the console can say why it isn't the one picked.
    expect(places.list()[0]?.playing).toMatchObject(livingRoom);
    places.speaking.quieter("home", true);
    expect(quieter).toEqual(["mac-audio true", "cast-living-room-speaker true"]);
    busy.clear();
    places.refresh();
    expect(places.device("home", "speaker")).toEqual(livingRoom);
    expect(places.list()[0]?.playing).toBeUndefined();
  });

  it("speaks on a busy speaker when no other can", () => {
    const livingRoom = { id: "cast-living-room-speaker", name: "Living room speaker" };
    const { hub, open } = pool([livingRoom]);
    hub.attach("cast-living-room-speaker", { sendJson() {} }, { camera: false, microphone: false });
    const places = open({}, undefined, { busy: () => true });
    expect(places.device("home", "speaker")).toEqual(livingRoom);
  });

  it("hears and speaks through the Mac's own audio once it is there, and keeps the page's camera", () => {
    const mac = { id: "mac-audio", name: "Mac speakers and mic" };
    const { connect, open } = pool([mac, computer]);
    connect("computer");
    const places = open({}, (role) => (role === "camera" ? undefined : "mac-audio"));
    expect(places.device("home", "microphone")).toEqual(computer);
    connect("mac-audio", { camera: false, microphone: true });
    expect(places.device("home", "microphone")).toEqual(mac);
    expect(places.device("home", "speaker")).toEqual(mac);
    expect(places.device("home", "camera")).toEqual(computer);
    expect(matchDevice("mac", [mac, computer], "speaker")).toEqual([mac]);
    expect(matchDevice("mac", [mac, computer], "camera")).toEqual([computer]);
  });

  it("hears and speaks through a Linux or Windows computer's own audio, and still sees through the page", () => {
    const own = { id: "computer-audio", name: "Computer speakers and mic" };
    const { connect, open } = pool([own, computer]);
    connect("computer");
    const places = open({}, (role) => (role === "camera" ? undefined : "computer-audio"));
    connect("computer-audio", { camera: false, microphone: true });
    expect(places.device("home", "microphone")).toEqual(own);
    expect(places.device("home", "speaker")).toEqual(own);
    expect(places.device("home", "camera")).toEqual(computer);
    expect(matchDevice("computer", [own, computer], "microphone")).toEqual([own]);
    expect(matchDevice("pc", [own, computer], "speaker")).toEqual([own]);
    expect(matchDevice("computer", [own, computer], "camera")).toEqual([computer]);
    // A place that lists the computer gets both.
    expect(matchDevice("computer", [own, computer])).toEqual([own, computer]);
    expect(matchDevice("This computer", [own, computer], "microphone")).toEqual([computer]);
  });

  it("hears one microphone per place, not every device", () => {
    const { connect, open } = pool();
    const computerSensor = connect("computer");
    const phoneSensor = connect("p1");
    const places = open();
    const heard: number[] = [];
    places.microphones.onAudio("home", (audio) => heard.push(audio[0] ?? 0));
    computerSensor.audio(1);
    phoneSensor.audio(2);
    expect(heard).toEqual([1]);
    expect(places.device("home", "microphone")).toEqual(computer);
  });

  it("listens where a sound is heard clearly best, from just before it began", () => {
    const { connect, open, logs } = pool([computer, phone]);
    const computerSensor = connect("computer");
    const phoneSensor = connect("p1");
    let clock = 0;
    let steady = true;
    const places = open({}, undefined, { now: () => clock, steady: () => steady });
    const heard: number[] = [];
    places.microphones.onAudio("home", (audio) => heard.push(audio[0] ?? 0));
    expect(places.device("home", "microphone")).toEqual(computer);
    // A quiet room, then someone talks close to the phone, not to the computer.
    const both = (atComputer: number, atPhone: number) => {
      computerSensor.audio(atComputer);
      phoneSensor.audio(atPhone);
      clock += 100;
    };
    for (let i = 0; i < 25; i += 1) both(30, 31);
    // During a conversation the place stays where it is.
    steady = false;
    both(30, 3000);
    for (let i = 0; i < 25; i += 1) both(30, 31);
    expect(places.device("home", "microphone")).toEqual(computer);
    steady = true;
    heard.length = 0;
    both(30, 3000);
    expect(places.device("home", "microphone")).toEqual(phone);
    expect(logs.some((line) => line.startsWith("Sam's iPhone hears best"))).toBe(true);
    // The phone's last moments, then what it hears now; nothing more from the computer.
    expect(heard).toContain(31);
    expect(heard.at(-1)).toBe(3000);
    both(5, 3000);
    expect(heard.at(-1)).toBe(3000);
    // Now the user, heard here, is at the phone, and the phone answers.
    places.userHeard("home");
    expect(places.whereabouts()?.deviceId).toBe("p1");
    expect(places.device("home", "speaker")).toEqual(phone);
    places.close();
  });

  it("compares no microphones once one is picked", async () => {
    const { connect, open } = pool([computer, phone]);
    const computerSensor = connect("computer");
    const phoneSensor = connect("p1");
    let clock = 0;
    const places = open(
      { home: { devices: "all", folders: "all", microphone: "This computer" } },
      undefined,
      {
        now: () => clock,
      },
    );
    places.microphones.onAudio("home", () => {});
    for (let i = 0; i < 30; i += 1) {
      computerSensor.audio(30);
      phoneSensor.audio(i < 29 ? 30 : 3000);
      clock += 100;
    }
    expect(places.device("home", "microphone")).toEqual(computer);
    // Heard with nothing to compare, the user is at the microphone that heard them.
    places.userHeard("home");
    expect(places.whereabouts()?.deviceId).toBe("computer");
    places.close();
  });

  it("doesn't hear Varys from a speaker in the room that it casts to", async () => {
    const den = { id: "cast-den", name: "Den speaker" };
    const { connect, open, hub } = pool([phone, den]);
    const phoneSensor = connect("p1");
    let finish = () => {};
    hub.attach("cast-den", { sendJson() {} }, { camera: false, microphone: false }).player({
      play: () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    });
    const places = open({ home: { devices: "all", folders: "all", speaker: "Den speaker" } });
    expect(places.device("home", "speaker")).toEqual(den);
    expect(places.speakers.playsLines?.("home")).toBe(true);
    const heard: number[] = [];
    places.microphones.onAudio("home", (audio) => heard.push(audio[0] ?? 0));
    phoneSensor.audio(1);
    const playing = places.speakers.play("home", speech());
    await new Promise((resolve) => setImmediate(resolve));
    phoneSensor.audio(2);
    finish();
    await playing;
    phoneSensor.audio(3);
    // Right after, the room's echo still dies away.
    expect(heard).toEqual([1, 0, 0]);
    await new Promise((resolve) => setTimeout(resolve, 350));
    phoneSensor.audio(4);
    expect(heard).toEqual([1, 0, 0, 4]);
  });

  it("switches to a picked device at once and keeps the pick", async () => {
    const { connect, open, saved } = pool();
    const computerSensor = connect("computer");
    const phoneSensor = connect("p1");
    const places = open();
    const heard: number[] = [];
    places.microphones.onAudio("home", (audio) => heard.push(audio[0] ?? 0));
    const choice = await places.choose("microphone", "phone");
    expect(choice).toEqual({ place: "home", device: phone, ready: true });
    computerSensor.audio(1);
    phoneSensor.audio(2);
    expect(heard).toEqual([2]);
    expect(saved).toEqual([["home", "microphone", "Sam's iPhone"]]);
    await places.choose("microphone", undefined);
    phoneSensor.audio(3);
    computerSensor.audio(4);
    expect(heard).toEqual([2, 3]);
    expect(saved.at(-1)).toEqual(["home", "microphone", undefined]);
  });

  it("falls back when the picked device leaves, and goes back when it returns", () => {
    const { connect, open, logs } = pool();
    const computerSensor = connect("computer");
    const phoneSensor = connect("p1");
    const places = open({ home: { devices: "all", folders: "all", microphone: "Sam's iPhone" } });
    const heard: number[] = [];
    places.microphones.onAudio("home", (audio) => heard.push(audio[0] ?? 0));
    phoneSensor.audio(1);
    phoneSensor.detach();
    expect(places.device("home", "microphone")).toEqual(computer);
    computerSensor.audio(2);
    const back = connect("p1");
    back.audio(3);
    computerSensor.audio(4);
    expect(heard).toEqual([1, 2, 3]);
    expect(logs).toContain("using the microphone of This computer");
  });

  it("only uses a microphone or camera that is on", () => {
    const { connect, open } = pool();
    connect("computer", { camera: false, microphone: true });
    connect("p1", { camera: true, microphone: false });
    const places = open();
    expect(places.device("home", "microphone")).toEqual(computer);
    expect(places.device("home", "camera")).toEqual(phone);
    expect(places.device("home", "speaker")).toEqual(computer);
  });

  it("plays on the place's speaker only, and says it is speaking there", async () => {
    const { connect, open, played } = pool();
    connect("computer");
    connect("p1");
    const places = open({ home: { devices: "all", folders: "all", speaker: "p1" } });
    const speaking: string[] = [];
    places.speaking.onSpeaking((id, on) => speaking.push(`${id} ${on}`));
    expect(places.speakers.playsLines?.("home")).toBe(false);
    await places.speakers.play("home", speech());
    expect(speaking).toEqual(["p1 true", "home true", "p1 false", "home false"]);
    expect([...new Set(played)]).toEqual(["p1"]);
    // A device id still reaches that device.
    await places.speakers.play("computer", speech());
    expect(played.at(-1)).toBe("computer");
  });

  it("keeps two places to their own devices", () => {
    const { connect, open } = pool();
    const desk = connect("computer");
    const garage = connect("w1");
    const places = open({
      desk: { devices: ["This computer"], folders: "all" },
      garage: { devices: ["garage webcam"], folders: "all" },
    });
    const heard: string[] = [];
    places.microphones.onAudio("desk", () => heard.push("desk"));
    places.microphones.onAudio("garage", () => heard.push("garage"));
    garage.audio(1);
    desk.audio(2);
    expect(heard).toEqual(["garage", "desk"]);
    expect(places.placeOf("w1")).toBe("garage");
    expect(places.list().map((place) => place.name)).toEqual(["desk", "garage"]);
  });

  it("names a single place after where it hears", () => {
    const { connect, open } = pool();
    connect("p1");
    expect(open().list()[0]?.name).toBe("Sam's iPhone");
  });

  it("says when a device is unknown or unclear", async () => {
    const { open } = pool([computer, phone, { id: "p2", name: "Work iPhone" }]);
    const places = open();
    await expect(places.choose("camera", "toaster")).rejects.toThrow('No device called "toaster"');
    await expect(places.choose("camera", "iphone")).rejects.toThrow(
      '"iphone" could be Sam\'s iPhone or Work iPhone',
    );
    await expect(places.choose("camera", "work", "garage")).rejects.toThrow("no place called");
    // Picked while away: used once it connects.
    expect(await places.choose("camera", "work")).toMatchObject({ ready: false });
  });
});

describe("matchDevice", () => {
  const devices = [computer, phone, webcam];
  it("finds devices by id, name, part of a name, or 'computer'", () => {
    expect(matchDevice("p1", devices)).toEqual([phone]);
    expect(matchDevice("sam's iphone", devices)).toEqual([phone]);
    expect(matchDevice("phone", devices)).toEqual([phone]);
    expect(matchDevice("Mac", devices)).toEqual([computer]);
    expect(matchDevice("webcam", devices)).toEqual([webcam]);
    expect(matchDevice("", devices)).toEqual([]);
  });
});

describe("useByVoice", () => {
  it("picks a device by voice, and leaves words that name none to the agent", async () => {
    const tv = { id: "cast-tv", name: "TV speaker" };
    const { hub, open } = pool([tv]);
    hub.attach("cast-tv", { sendJson() {} }, { camera: false, microphone: false });
    const places = open();
    expect(await useByVoice(places, "speak from the TV")).toBe("Using the speaker of TV speaker.");
    expect(places.device("home", "speaker")).toEqual(tv);
    expect(await useByVoice(places, "talk on the subject of tides")).toBeUndefined();
    // "It" is part of a name ("Kitchen speaker"), but here it means what was said before.
    const kitchen = { id: "cast-kitchen", name: "Kitchen speaker" };
    const more = pool([kitchen]);
    more.hub.attach("cast-kitchen", { sendJson() {} }, { camera: false, microphone: false });
    const other = more.open();
    expect(await useByVoice(other, "talk through it")).toBeUndefined();
    expect(await useByVoice(other, "talk over it again")).toBeUndefined();
    expect(other.device("home", "speaker")).toEqual(kitchen);
    expect(more.saved).toEqual([]);
    expect(await useByVoice(places, "use the toaster speaker")).toContain(
      'No device called "toaster"',
    );
  });

  it("speaks from the computer's own audio when asked for the computer", async () => {
    const mac = { id: "mac-audio", name: "Mac speakers and mic" };
    expect(matchDevice("computer", [mac, computer], "speaker")).toEqual([mac]);
    expect(matchDevice("laptop", [mac, computer], "microphone")).toEqual([mac]);
    // A place that lists the computer gets both.
    expect(matchDevice("mac", [mac, computer])).toEqual([mac, computer]);
  });
});

describe("the speaker", () => {
  it("follows the microphone, so Varys answers where it was spoken to", () => {
    const { connect, open, logs } = pool([phone, computer]);
    const phoneSensor = connect("p1");
    connect("computer");
    const places = open();
    expect(places.device("home", "speaker")).toEqual(phone);
    // The phone is locked: its microphone and camera go off, and both roles move to the computer.
    phoneSensor.status({ camera: false, microphone: false });
    expect(places.device("home", "microphone")).toEqual(computer);
    expect(places.device("home", "speaker")).toEqual(computer);
    expect(logs).toContain("using the speaker of This computer");
  });

  it("speaks beside the user, even over a picked speaker, and goes back once they have left", async () => {
    const { connect, open, logs } = pool([phone, computer]);
    connect("p1");
    connect("computer");
    let clock = 1000;
    const places = open(
      { home: { devices: "all", folders: "all", speaker: "Sam's iPhone" } },
      undefined,
      { now: () => clock },
    );
    expect(places.device("home", "speaker")).toEqual(phone);
    // The user types on the computer.
    places.userAt("computer");
    expect(places.whereabouts()).toEqual({ deviceId: "computer", since: 1000 });
    expect(places.device("home", "speaker")).toEqual(computer);
    expect(logs).toContain("using the speaker of This computer");
    // Five minutes without a sign: they have left, and the picked speaker speaks again.
    clock += whereaboutsStaleMs;
    places.refresh();
    expect(places.whereabouts()).toBeUndefined();
    expect(places.device("home", "speaker")).toEqual(phone);
    places.close();
  });

  it("keeps a speaker the user picks while they stay where they picked it", async () => {
    const tablet = { id: "t1", name: "Kitchen tablet" };
    const { connect, open } = pool([phone, computer, tablet]);
    connect("p1");
    connect("computer");
    connect("t1");
    let clock = 1000;
    const places = open({}, undefined, { now: () => clock });
    places.userAt("computer");
    expect(places.device("home", "speaker")).toEqual(computer);
    // "Speak from the phone", said at the computer: staying there doesn't undo it.
    clock += 1000;
    await places.choose("speaker", "Sam's iPhone");
    clock += 1000;
    places.userAt("computer");
    expect(places.device("home", "speaker")).toEqual(phone);
    // Nor does a break: back at the computer, the pick made there holds.
    clock += whereaboutsStaleMs + 1000;
    places.userAt("computer");
    expect(places.device("home", "speaker")).toEqual(phone);
    // They go to the kitchen, and Varys follows them there.
    clock += 1000;
    places.userAt("t1");
    expect(places.device("home", "speaker")).toEqual(tablet);
    // Back at the computer where they picked the phone: the pick speaks again.
    clock += 1000;
    places.userAt("computer");
    expect(places.device("home", "speaker")).toEqual(phone);
    // Back on automatic, the speaker follows them at once.
    await places.choose("speaker", undefined);
    expect(places.device("home", "speaker")).toEqual(computer);
    places.close();
  });

  it("keeps a speaker picked while Varys didn't know where the user was", async () => {
    const tablet = { id: "t1", name: "Kitchen tablet" };
    const { connect, open } = pool([phone, computer, tablet]);
    connect("p1");
    connect("computer");
    connect("t1");
    let clock = 1000;
    const places = open({}, undefined, { now: () => clock });
    await places.choose("speaker", "Sam's iPhone");
    // The next keystroke shows where they were: staying there doesn't undo the pick.
    clock += 1000;
    places.userAt("computer");
    expect(places.device("home", "speaker")).toEqual(phone);
    // Going elsewhere does.
    clock += 1000;
    places.userAt("t1");
    expect(places.device("home", "speaker")).toEqual(tablet);
    places.close();
  });

  it("knows the user is at the one microphone that heard them", () => {
    const { connect, open } = pool([computer, phone]);
    connect("computer", { camera: true, microphone: false });
    connect("p1");
    let clock = 1000;
    const places = open({}, undefined, { now: () => clock });
    places.microphones.onAudio("home", () => {});
    expect(places.whereabouts()).toBeUndefined();
    places.userHeard("home");
    expect(places.whereabouts()).toEqual({ deviceId: "p1", since: 1000 });
    // Long after, Varys can't tell where they are now, but knows where they were last.
    clock += whereaboutsStaleMs;
    expect(places.whereabouts()).toBeUndefined();
    expect(places.lastSeen()).toBe("p1");
    places.close();
  });

  it("listens where the user went, too", () => {
    const { connect, open } = pool([computer, phone]);
    connect("computer");
    connect("p1");
    const places = open();
    places.microphones.onAudio("home", () => {});
    expect(places.device("home", "microphone")).toEqual(computer);
    places.userAt("p1");
    expect(places.device("home", "microphone")).toEqual(phone);
    places.userAt("computer");
    expect(places.device("home", "microphone")).toEqual(computer);
    places.close();
  });

  it("counts any of the computer's own devices as the computer", () => {
    const mac = { id: "mac-audio", name: "Mac speakers and mic" };
    const { connect, open } = pool([mac, computer, phone]);
    connect("computer");
    connect("p1");
    connect("mac-audio", { camera: false, microphone: true });
    const places = open(
      { home: { devices: "all", folders: "all", speaker: "Sam's iPhone" } },
      (role) => (role === "camera" ? undefined : "mac-audio"),
    );
    places.userAt("computer");
    expect(places.device("home", "speaker")).toEqual(mac);
    places.close();
  });

  it("leaves a device whose audio call ended, and comes back when it is up again", () => {
    const { connect, open } = pool([phone, computer]);
    const phoneSensor = connect("p1", { camera: true, microphone: false });
    connect("computer", { camera: false, microphone: false });
    const places = open({ home: { devices: "all", folders: "all", speaker: "Sam's iPhone" } });
    expect(places.device("home", "speaker")).toEqual(phone);
    phoneSensor.peer.close();
    expect(places.device("home", "speaker")).toEqual(computer);
    phoneSensor.call(createFakePeer());
    expect(places.device("home", "speaker")).toEqual(phone);
  });

  it("speaks from the phone in the user's hand over the speaker config.json picks", async () => {
    const mini = { id: "cast-mini", name: "Bedroom Mini" };
    const { connect, open } = pool([phone, computer, mini]);
    const phoneSensor = connect("p1", { camera: false, microphone: true });
    connect("computer", { camera: false, microphone: false });
    connect("cast-mini", { camera: false, microphone: false });
    let clock = 1000;
    const places = open(
      { home: { devices: "all", folders: "all", speaker: "Bedroom Mini" } },
      undefined,
      { now: () => clock },
    );
    // Connected, but nobody has touched it: it may sit on a shelf.
    expect(places.device("home", "speaker")).toEqual(mini);
    phoneSensor.inUse();
    expect(places.device("home", "speaker")).toEqual(phone);
    // Long after the last touch, the phone is still in their hand while its page is open.
    clock += whereaboutsStaleMs + 1000;
    places.refresh();
    expect(places.whereabouts()).toBeUndefined();
    expect(places.device("home", "speaker")).toEqual(phone);
    // "Talk to me through the Mini" wins over it.
    await places.choose("speaker", "Bedroom Mini");
    expect(places.device("home", "speaker")).toEqual(mini);
    places.close();
  });

  it("leaves the phone once its page closes, and needs a touch again once it is back", () => {
    const mini = { id: "cast-mini", name: "Bedroom Mini" };
    const { connect, open } = pool([phone, computer, mini]);
    const phoneSensor = connect("p1", { camera: false, microphone: true });
    connect("computer", { camera: false, microphone: false });
    connect("cast-mini", { camera: false, microphone: false });
    let clock = 1000;
    const places = open(
      { home: { devices: "all", folders: "all", speaker: "Bedroom Mini" } },
      undefined,
      { now: () => clock },
    );
    phoneSensor.inUse();
    clock += whereaboutsStaleMs + 1000;
    places.refresh();
    expect(places.device("home", "speaker")).toEqual(phone);
    phoneSensor.peer.close();
    expect(places.device("home", "speaker")).toEqual(mini);
    // It connects again, maybe left on a shelf this time.
    const again = connect("p1", { camera: false, microphone: true });
    expect(places.device("home", "speaker")).toEqual(mini);
    again.inUse();
    clock += whereaboutsStaleMs + 1000;
    places.refresh();
    expect(places.device("home", "speaker")).toEqual(phone);
    places.close();
  });

  it("speaks for the user from a shared TV only beside it, or once they pick it until they go elsewhere", async () => {
    const tv = { id: "tv", name: "Living room TV", model: "TV" };
    const { connect, open } = pool([tv, computer, phone]);
    connect("tv", { camera: false, microphone: false });
    connect("computer", { camera: false, microphone: false });
    connect("p1", { camera: false, microphone: false });
    let clock = 1000;
    const places = open(
      { home: { devices: "all", folders: "all", speaker: "Living room TV" } },
      (role) => (role === "camera" ? undefined : "computer"),
      { now: () => clock },
    );
    // config.json picks the TV, but others watch it.
    expect(places.device("home", "speaker")).toEqual(computer);
    // "Talk to me through the TV", said at the computer: it holds while they stay.
    places.userAt("computer");
    clock += 1000;
    await places.choose("speaker", "Living room TV");
    expect(places.device("home", "speaker")).toEqual(tv);
    clock += 1000;
    places.userAt("computer");
    expect(places.device("home", "speaker")).toEqual(tv);
    // They go elsewhere: the TV is no longer theirs, even after they leave there too.
    clock += 1000;
    places.userAt("p1");
    expect(places.device("home", "speaker")).toEqual(phone);
    clock += whereaboutsStaleMs + 1000;
    places.refresh();
    expect(places.device("home", "speaker")).toEqual(computer);
    places.close();
  });

  it("uses a shared speaker when no other is on, and a TV the user says is theirs", () => {
    const tv = { id: "tv", name: "Living room TV", model: "TV" };
    const { connect, open } = pool([tv, computer]);
    connect("tv", { camera: false, microphone: false });
    const alone = open();
    expect(alone.device("home", "speaker")).toEqual(tv);
    alone.close();
    connect("computer", { camera: false, microphone: false });
    const config = { home: { devices: "all" as const, folders: "all" as const, speaker: "tv" } };
    const shared = open(config);
    expect(shared.device("home", "speaker")).toEqual(computer);
    shared.close();
    const theirs = open(config, undefined, {
      owners: { shared: [], personal: ["Living room TV"] },
    });
    expect(theirs.device("home", "speaker")).toEqual(tv);
    theirs.close();
  });

  it("keeps a shared speaker shared once it is known by its id", () => {
    const den = { id: "cast-abc", name: "Den speaker", namedByDevice: true };
    const { connect, open } = pool([den, computer]);
    connect("cast-abc", { camera: false, microphone: false });
    connect("computer", { camera: false, microphone: false });
    const places = open(
      { home: { devices: "all", folders: "all", speaker: "cast-abc" } },
      undefined,
      { owners: { shared: ["Old den name"], personal: [] } },
    );
    expect(places.device("home", "speaker")).toEqual(den);
    places.keepById("cast-abc", ["Old den name"]);
    expect(places.device("home", "speaker")).toEqual(computer);
    places.close();
  });

  it("is told which speakers are shared and which are the user's own, and keeps it", async () => {
    const tv = { id: "cast-tv", name: "Living room TV", model: "TV", namedByDevice: true };
    const mini = { id: "m1", name: "Bedroom Mini" };
    const { connect, open } = pool([tv, mini, computer]);
    for (const id of ["cast-tv", "m1", "computer"]) {
      connect(id, { camera: false, microphone: false });
    }
    const kept: unknown[] = [];
    const places = open(
      { home: { devices: "all", folders: "all", speaker: "Bedroom Mini" } },
      undefined,
      {
        saveOwners: async (owners) => {
          kept.push(owners);
        },
      },
    );
    expect(places.list()[0]?.shared).toEqual(["cast-tv"]);
    expect(places.device("home", "speaker")).toEqual(mini);
    // "The Mini is shared too."
    expect(await places.share("mini", true)).toEqual({ device: mini, shared: true });
    expect(places.device("home", "speaker")).toEqual(computer);
    expect(places.list()[0]?.shared).toEqual(["cast-tv", "m1"]);
    // "The TV is mine": kept by its id, which stays when it is renamed.
    await places.share("TV", false);
    expect(places.list()[0]?.shared).toEqual(["m1"]);
    // "The Mini is mine after all": once in one list only.
    await places.share("Bedroom Mini", false);
    expect(places.device("home", "speaker")).toEqual(mini);
    expect(kept.at(-1)).toEqual({ shared: [], personal: ["cast-tv", "Bedroom Mini"] });
    await expect(places.share("kitchen", true)).rejects.toThrow('No device called "kitchen"');
    places.close();
  });
});

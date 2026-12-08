import type { EyeState, LiveState } from "../console/protocol.js";
import type { ViewState, VoiceState } from "../control/control-protocol.js";
import type { Conductor, DeviceState } from "../conversation/conductor.js";
import { speakerName } from "../conversation/conversation-log.js";
import type { Unsubscribe } from "../core/event-bus.js";
import type { AudioSource, FrameSource, JpegBytes } from "../core/providers.js";
import { taskIdPrefix } from "../memory/shelf.js";
import type { Routine, Trigger } from "../routines/routine.js";
import { nextFireTime } from "../routines/schedule.js";
import type { FacesInView } from "../senses/faces-in-view.js";
import { jpegSize } from "../sensors/jpeg-size.js";
import type { Places, Role } from "../server/places.js";
import { decodeJpeg, encodeJpeg, fitWithin, resizeRgb } from "../vision/image.js";
import type { App } from "./app.js";

// What the terminal view of `varys start` shows, read from the running app: the voice state, places
// and their devices, microphone levels, the user's sessions and tasks, what was said lately and the
// routines with when they run next. cli/view draws it; this only gathers it.

export interface ViewSourceParts {
  /** Undefined until the app has started. */
  app: () => App | undefined;
  places: Pick<Places, "list">;
  /** Hears a place's microphone by its id. */
  microphones: AudioSource;
  conductor: Pick<Conductor, "state">;
  /** The latest log lines, as the console's timeline has them. */
  log?: () => { at: string; text: string }[];
  /** When each heard, seen, done or said line happened, for the day's tape. */
  marks?: () => NonNullable<ViewState["today"]>;
  /** Whether a device is connected, and its camera and microphone are on. */
  sensorStatus?: (deviceId: string) => { camera: boolean; microphone: boolean } | undefined;
  /** The cameras' latest frames, for the view's small picture of what the camera sees. */
  frames?: FrameSource;
  consoleUrl?: string;
  tokensToday?: () => number;
  /** When Varys last heard the user without the wake word and stayed quiet, and why. */
  stayedQuiet?: () => { at: number; why: string } | undefined;
  /** What a place's microphone hears right now, such as `["speech", "music"]`. */
  hearing?: (placeId: string) => string[];
  /** The faces in a camera's latest frame, for the console's picture of what Varys sees. */
  faces?: Pick<FacesInView, "boxes" | "ready">;
  now?: () => number;
}

/** What the terminal view shows, built from what Varys already knows, with no model call. */
export interface ViewSource {
  snapshot(): ViewState;
  /** Just the voice and the microphone, for the console's live panel; takes no picture. */
  live(): LiveState;
  /** A small picture of what the place's camera sees, for the console; none with no camera. */
  eye(): Promise<EyeState | undefined>;
  close(): void;
}

/** A message to or from an agent shows on the console's switchboard this long. */
const liveMoveMs = 8000;
/** The switchboard keeps a run's agent in view this long after its last message. */
const liveAgentMs = 60_000;
const maxLiveAgents = 6;

/** Earlier notes kept per session or task, for the picked row's card. */
const maxSteps = 3;
const maxTracked = 100;

/** Sessions and tasks the view lists: those active in the last 5 hours. */
const viewWindowMs = 5 * 3_600_000;
const levelEveryMs = 100;
const levelCount = 12;
const maxLog = 40;
/** The camera picture: its size in pixels, and how often it is taken while someone watches. */
const eyeWidth = 32;
const eyeHeight = 16;
const eyeEveryMs = 1000;
/** The console's picture of what Varys sees: small, so it is cheap to send every second. */
const consoleEyeWidth = 480;
const consoleEyeHeight = 270;
/**
 * A frame no longer than this on its long side, as phones and the computer's camera send them,
 * goes to the console as it came: making it smaller would take its decoding and encoding again,
 * 50 ms of Varys's main thread every second, for a picture on this same computer.
 */
const consoleEyeAsSent = 640;
/** The picture is only taken while a view asked for the state this recently. */
const watchedMs = 3000;

const voiceWords: Record<DeviceState, VoiceState> = {
  idle: "ready",
  talking: "listening",
  working: "working",
  asking: "asking",
  speaking: "speaking",
};

function quoted(phrases: readonly string[]): string {
  return phrases.map((phrase) => `"${phrase}"`).join(" or ");
}

/** When a routine runs, in words, e.g. "when you come in" or "every day at 23:00". */
export function describeTrigger(trigger: Trigger): string {
  switch (trigger.on) {
    case "person_entered":
      return "when you come in";
    case "person_left":
      return "when you leave";
    case "user_said":
      return trigger.phrases === undefined
        ? "when you ask for it"
        : `when you say ${quoted(trigger.phrases)}`;
    case "agent_notification":
      return trigger.sources === undefined
        ? "when an agent reports"
        : `when ${trigger.sources.join(" or ")} reports`;
    case "event":
      return `on ${trigger.event}`;
    case "schedule": {
      const schedule = trigger.schedule;
      if ("every" in schedule) {
        const minutes = Math.round(schedule.every / 60_000);
        return minutes % 60 === 0 ? `every ${minutes / 60}h` : `every ${minutes}m`;
      }
      const days = schedule.days === undefined ? "every day" : schedule.days.join(", ");
      return `${days} at ${schedule.at.join(", ")}`;
    }
  }
}

/** Microphone loudness from 0 to 1, on a decibel scale so quiet speech still shows. */
export function audioLevel(audio: Int16Array): number {
  if (audio.length === 0) return 0;
  let sum = 0;
  for (const sample of audio) sum += sample * sample;
  const rms = Math.sqrt(sum / audio.length) / 32768;
  if (rms <= 0) return 0;
  const db = 20 * Math.log10(rms);
  return Math.min(1, Math.max(0, (db + 60) / 50));
}

/** The console's picture of a camera frame, as base64 JPEG. */
function consolePicture(frame: JpegBytes): string {
  const sent = jpegSize(frame);
  if (sent !== undefined && Math.max(sent.width, sent.height) <= consoleEyeAsSent) {
    return Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength).toString("base64");
  }
  const image = decodeJpeg(frame);
  const size = fitWithin(image.width, image.height, consoleEyeWidth, consoleEyeHeight);
  const small = size.width === image.width ? image : resizeRgb(image, size.width, size.height);
  return Buffer.from(encodeJpeg(small, 70)).toString("base64");
}

export function createViewSource(parts: ViewSourceParts): ViewSource {
  const now = parts.now ?? Date.now;
  const levels: number[] = Array.from({ length: levelCount }, () => 0);
  let peak = 0;
  let heard: { place: string; stop: Unsubscribe } | undefined;

  const place = () => parts.places.list()[0];

  /** Follows the microphone of the place the view shows, which can change with `varys use`. */
  const follow = (id: string | undefined) => {
    if (heard?.place === id) return;
    heard?.stop();
    heard = undefined;
    if (id === undefined) return;
    heard = {
      place: id,
      stop: parts.microphones.onAudio(id, (audio) => {
        peak = Math.max(peak, audioLevel(audio));
      }),
    };
  };

  let eye: ViewState["eye"];
  let askedAt = Number.NEGATIVE_INFINITY;
  let looking = false;
  /** A small grey picture of the place's camera, taken only while a view is open. */
  const look = async () => {
    const camera = place()?.using.camera;
    if (looking || parts.frames === undefined || now() - askedAt > watchedMs) return;
    if (camera === undefined) {
      eye = undefined;
      return;
    }
    looking = true;
    try {
      const frame = decodeJpeg(await parts.frames.latestFrame(camera.id));
      const small = resizeRgb(frame, eyeWidth, eyeHeight);
      const pixels: number[] = [];
      for (let index = 0; index < eyeWidth * eyeHeight; index += 1) {
        const r = small.data[index * 3] ?? 0;
        const g = small.data[index * 3 + 1] ?? 0;
        const b = small.data[index * 3 + 2] ?? 0;
        pixels.push(Math.round(0.299 * r + 0.587 * g + 0.114 * b));
      }
      eye = { camera: camera.name, width: eyeWidth, height: eyeHeight, pixels, at: now() };
    } catch {
      // No frame yet, or the camera is off: the view says so instead.
      eye = undefined;
    } finally {
      looking = false;
    }
  };

  // The meter and the picture only run while a view watches: with none open, Varys neither
  // wakes ten times a second nor measures every bit of audio for nobody.
  let watchedAt = Number.NEGATIVE_INFINITY;
  let timers: ReturnType<typeof setInterval>[] = [];
  let closed = false;
  const rest = () => {
    for (const each of timers) clearInterval(each);
    timers = [];
    follow(undefined);
    levels.fill(0);
    peak = 0;
  };
  const measure = () => {
    if (now() - watchedAt > watchedMs) {
      rest();
      return;
    }
    follow(place()?.id);
    levels.push(peak);
    levels.splice(0, levels.length - levelCount);
    peak = 0;
  };
  const watch = (at: number) => {
    watchedAt = at;
    if (closed || timers.length > 0) return;
    follow(place()?.id);
    timers = [setInterval(measure, levelEveryMs), setInterval(() => void look(), eyeEveryMs)];
    for (const each of timers) each.unref?.();
  };

  const device = (id: string, name: string, role: Role) => {
    const status = parts.sensorStatus?.(id);
    const on =
      status === undefined
        ? false
        : role === "camera"
          ? status.camera
          : role === "microphone"
            ? status.microphone
            : true;
    return { name, on };
  };

  const routineRow = (routine: Routine, app: App, at: number) => {
    const last = app.shelf
      .entries()
      .filter(
        (entry) =>
          entry.kind === "task" &&
          entry.title === routine.name &&
          !entry.id.startsWith(taskIdPrefix),
      )
      .at(-1);
    const trigger = routine.trigger;
    let nextRun: number | undefined;
    if (trigger.on === "schedule" && routine.enabled) {
      // The scheduler's own time: an `every` schedule counts from its last run, not from now.
      try {
        nextRun = (
          app.nextRuns().get(routine.name) ?? nextFireTime(trigger.schedule, new Date(at))
        ).getTime();
      } catch {
        nextRun = undefined;
      }
    }
    return {
      name: routine.name,
      when: describeTrigger(trigger),
      enabled: routine.enabled,
      ...(last === undefined
        ? {}
        : {
            lastRun: {
              at: last.at,
              state: last.state,
            },
          }),
      nextRun,
    };
  };

  // What each session and task said before its current note, and when it last finished:
  // gathered from one snapshot to the next while a view watches.
  const tracks = new Map<
    string,
    { note?: string; steps: string[]; state?: string; doneAt?: number }
  >();
  const track = (key: string, note: string | undefined, state: string | undefined, at: number) => {
    let entry = tracks.get(key);
    if (entry === undefined) {
      entry = { steps: [], state };
      tracks.set(key, entry);
      if (tracks.size > maxTracked) tracks.delete(tracks.keys().next().value ?? key);
    }
    if (note !== undefined && note !== entry.note) {
      if (entry.note !== undefined) entry.steps = [...entry.steps, entry.note].slice(-maxSteps);
      entry.note = note;
    }
    const finished = state !== "working" && state !== "approval";
    if (entry.state === "working" && finished) entry.doneAt = at;
    if (state === "working") delete entry.doneAt;
    if (state === undefined) delete entry.state;
    else entry.state = state;
    return {
      ...(entry.steps.length === 0 ? {} : { steps: [...entry.steps] }),
      doneAt: entry.doneAt,
    };
  };

  const voiceNow = (): VoiceState => {
    const current = place();
    return current === undefined || current.using.microphone === undefined
      ? "no mic"
      : voiceWords[parts.conductor.state(current.id)];
  };

  return {
    live() {
      const at = now();
      watch(at);
      const app = parts.app();
      const voice = voiceNow();
      const lines = app?.conversation.lines() ?? [];
      const said =
        voice === "speaking"
          ? lines.findLast((entry) => entry.who === "varys" && entry.kind === undefined)?.text
          : undefined;
      // The switchboard: open sessions, and any agent a message just went to or came from.
      const agents = new Map<string, string | undefined>();
      for (const agent of app?.agents.active(viewWindowMs) ?? []) {
        if (agent.state === "ended") continue;
        agents.set(speakerName(agent.name), agent.state);
      }
      const moves: NonNullable<LiveState["moves"]> = [];
      for (const entry of lines) {
        if (at - entry.at > liveAgentMs) continue;
        const sent = entry.who === "varys" && (entry.kind === "sent" || entry.kind === "started");
        const agent = sent
          ? entry.to
          : entry.who === "varys" || entry.who === "you"
            ? undefined
            : entry.who;
        if (agent === undefined) continue;
        if (!agents.has(agent)) agents.set(agent, undefined);
        if (at - entry.at <= liveMoveMs)
          moves.push({ at: entry.at, agent, way: sent ? "out" : "back" });
      }
      const shown = [...agents].slice(0, maxLiveAgents);
      return {
        voice,
        levels: voice === "no mic" ? levels.map(() => 0) : [...levels],
        said,
        ...(shown.length === 0
          ? {}
          : {
              agents: shown.map(([name, state]) => ({
                name,
                state,
              })),
            }),
        ...(moves.length === 0 ? {} : { moves }),
      };
    },

    async eye() {
      const current = place();
      const camera = current?.using.camera;
      if (current === undefined || camera === undefined || parts.frames === undefined) {
        return undefined;
      }
      let jpeg: string;
      try {
        jpeg = consolePicture(await parts.frames.latestFrame(camera.id));
      } catch {
        return undefined;
      }
      const at = now();
      return {
        camera: camera.name,
        image: `data:image/jpeg;base64,${jpeg}`,
        faces: (parts.faces?.boxes(camera.id, at) ?? []).map(({ box, you }) => ({ ...box, you })),
        knowsYou: parts.faces?.ready() ?? false,
        hears: parts.hearing?.(current.id) ?? [],
        at,
      };
    },

    snapshot() {
      const at = now();
      askedAt = at;
      watch(at);
      const current = place();
      const app = parts.app();
      const microphone = current?.using.microphone;
      const voice = voiceNow();
      const devices = {
        microphone: microphone?.name,
        camera: current?.using.camera?.name,
        speaker: current?.using.speaker?.name,
      };
      const sessions =
        app?.agents.active(viewWindowMs).map((agent) => ({
          id: agent.id,
          sessionId: agent.sessionId,
          name: agent.name,
          lastActive: agent.lastActive,
          folder: agent.folder,
          state: agent.state,
          note: agent.note,
          harness: agent.harness,
          ...track(`session:${agent.id}`, agent.note, agent.state, at),
        })) ?? [];
      const tasks =
        app?.shelf
          .entries()
          .filter(
            (entry) =>
              entry.kind === "task" &&
              entry.id.startsWith(taskIdPrefix) &&
              at - entry.at <= viewWindowMs,
          )
          .reverse()
          // One row per session: a follow-up shows as its session's latest request.
          .filter(
            (entry, index, all) =>
              entry.sessionId === undefined ||
              all.findIndex((other) => other.sessionId === entry.sessionId) === index,
          )
          .map((entry) => ({
            title: entry.title,
            since: entry.since,
            at: entry.at,
            folder: entry.folder,
            sessionId: entry.sessionId,
            harness: entry.harness,
            state: entry.state,
            note: entry.note,
            ...track(
              `task:${entry.sessionId ?? `${entry.title}@${entry.since}`}`,
              entry.note,
              entry.state,
              at,
            ),
          })) ?? [];
      const places = parts.places.list().map((each) => {
        const devices: ViewState["places"][number]["devices"] = {};
        for (const role of ["microphone", "camera", "speaker"] as const) {
          const using = each.using[role];
          if (using !== undefined) devices[role] = device(using.id, using.name, role);
        }
        return {
          id: each.id,
          name: each.name,
          devices,
          playing: each.playing?.name,
        };
      });
      const tokensToday = parts.tokensToday?.();
      const midnight = new Date(at);
      midnight.setHours(0, 0, 0, 0);
      const today = (parts.marks?.() ?? []).filter((mark) => mark.at >= midnight.getTime());
      const hears = current === undefined ? [] : (parts.hearing?.(current.id) ?? []);
      const quiet = parts.stayedQuiet?.();
      return {
        place: { id: current?.id ?? "", name: current?.name ?? "" },
        places,
        consoleUrl: parts.consoleUrl,
        tokensToday,
        eye,
        voice,
        levels: voice === "no mic" ? levels.map(() => 0) : [...levels],
        ...(hears.length === 0 || voice === "no mic" ? {} : { hears }),
        ...(quiet === undefined
          ? {}
          : { stayedQuiet: { at: quiet.at, why: quiet.why.slice(0, 200) } }),
        devices,
        sessions,
        tasks,
        routines: app?.routines().map((routine) => routineRow(routine, app, at)) ?? [],
        conversation: app?.conversation.lines() ?? [],
        log: (parts.log?.() ?? []).slice(-maxLog),
        ...(today.length === 0 ? {} : { today }),
      };
    },

    close() {
      closed = true;
      rest();
    },
  };
}

import { join } from "node:path";
import type { EventBus } from "../core/event-bus.js";
import type { DeviceListener, FrameSource, PersonDetection } from "../core/providers.js";
import { errorMessage } from "../core/unknown.js";
import { createFacesInView, type FacesInView } from "../senses/faces-in-view.js";
import type { FrameStats } from "../sensors/hub.js";
import type { Places } from "../server/places.js";
import { explainNetworkError } from "../setup/network-error.js";
import type { VisionConfig } from "../vision/config.js";
import { type ClosablePersonDetector, loadPersonDetector } from "../vision/detector.js";
import { createLightWatcher } from "../vision/lights.js";
import { ensureModel, faceModels, isVisionModelInstalled } from "../vision/models.js";
import { createPresenceMonitor, presenceSettings } from "../vision/monitor.js";
import {
  createObjectTracker,
  objectChangeEvent,
  type ThingInView,
} from "../vision/objects-in-view.js";
import {
  arrivalEvent,
  createArrivals,
  createPeople,
  loadPeople,
  type People,
  peopleFileName,
} from "../vision/people.js";
import { createYourFace, faceFileName, loadFaceSamples } from "../vision/your-face.js";
import type { App } from "./app.js";
import { describeCamera } from "./camera-stats.js";

// Varys's sight, as `varys start` sets it up: the person detector on every camera, faces once
// it has learned the user's or the user named someone (and when one of them arrives), a light
// coming on, and everyday things coming into view. Each place's camera is checked while the
// place is watched (`listener`).

export interface SightParts {
  vision: VisionConfig;
  /** Varys's home, where the models and the user's face are kept. */
  home: string;
  /** config.json, named when a setting turned something off. */
  configFile: string;
  frames: FrameSource;
  places: Pick<Places, "ids" | "onChange" | "device">;
  frameStats: (deviceId: string) => FrameStats | undefined;
  bus: Pick<EventBus, "publish">;
  verbose: boolean;
  print: (line: string) => void;
  warn: (line: string) => void;
  /** The running app, once it is made. */
  app: () => Pick<App, "log" | "record" | "nameOf" | "waitingFor"> | undefined;
  /** Writes a line to the trace file, before the app is made. */
  trace: (line: string) => void;
}

/** The person detector, which needs a downloaded model; the real one unless given, for tests. */
export interface SightDependencies {
  loadPersonDetector?: typeof loadPersonDetector;
}

export interface Sight {
  /** Tells the user from others on camera by face, once it has learned theirs. */
  faces(): FacesInView | undefined;
  /** The people the user named, whose faces Varys remembers when asked. */
  people: People;
  /** Why Varys can't tell faces apart, when it can't; for `varys learn face`. */
  facesOff(): string;
  /** The face models are still downloading. */
  facesLoading(): boolean;
  /** Whether the cameras are checked for people. */
  seesPeople(): boolean;
  /** The everyday things in view in a place, e.g. a cat; undefined while cameras aren't checked. */
  thingsInView(place: string): ThingInView[] | undefined;
  /** The user spoke on a device in their own voice, from `startedAt`: learns the face in view. */
  userSpoke(deviceId: string, startedAt: number): void;
  /** Told each person check on a camera, e.g. by a watch in progress. */
  onDetection(listener: (place: string, detection: PersonDetection) => void): () => void;
  /** Fetches the face models in the background, when they are missing. */
  downloadFaces(): void;
  /** Checks each watched place's camera; undefined when person detection is off. */
  listener: DeviceListener | undefined;
  /** What Varys sees, for the start banner's status line. */
  sees: string[];
}

export async function startSight(
  parts: SightParts,
  dependencies: SightDependencies = {},
): Promise<Sight> {
  const { vision, print, warn } = parts;
  const sees: string[] = [];
  let listener: DeviceListener | undefined;
  /** Lines about learning the user's face; the app is made later. */
  const faceTrace = (line: string) => {
    const app = parts.app();
    if (line.startsWith("learned your face:")) app?.log(line);
    else if (app === undefined) parts.trace(`  ${line}`);
    else app.record(line);
  };
  // Tells the user from others on camera by face, once it has learned theirs.
  let faces: FacesInView | undefined;
  /** Why Varys can't tell faces apart, when it can't; for `varys learn face`. */
  let facesOff = `Telling faces apart is off: "vision.faces.enabled" is false in ${parts.configFile}.`;
  /** The face models are still downloading. */
  let facesLoading = false;
  // Made even with faces off, so that the user can still have Varys forget someone.
  const peopleFile = join(parts.home, peopleFileName);
  const people = createPeople({
    file: peopleFile,
    people: await loadPeople(peopleFile),
    trace: faceTrace,
  });
  if (vision.faces.enabled) {
    const file = join(parts.home, faceFileName);
    faces = createFacesInView(
      createYourFace({ file, samples: await loadFaceSamples(file), trace: faceTrace }),
      people,
    );
  }
  /** Fetches the face models after start, when they are missing; set once the detector runs. */
  let downloadFaces: (() => void) | undefined;
  /** Whether the cameras are checked for people. */
  let seesPeople = false;
  /** Told each person check on a camera, e.g. by a watch in progress. */
  const detectionListeners = new Set<(place: string, detection: PersonDetection) => void>();
  /** The everyday things in view in a place, e.g. a cat; undefined while cameras aren't checked. */
  let thingsInView: (place: string) => ThingInView[] | undefined = () => undefined;
  try {
    const loadDetector = dependencies.loadPersonDetector ?? loadPersonDetector;
    const load = (withFaces: boolean) =>
      loadDetector(vision.detector, {
        home: parts.home,
        faces: withFaces,
        onFacesOff: (why) => {
          faces = undefined;
          facesOff = `Telling who is on camera is off: ${why}`;
          warn(facesOff);
        },
      });
    const facesInstalled =
      faces !== undefined &&
      (await Promise.all(faceModels.map((spec) => isVisionModelInstalled(spec, parts.home)))).every(
        Boolean,
      );
    let current = await load(facesInstalled);
    let detectorClosed = false;
    // The monitor keeps this one; behind it, a detector that also knows faces can take over.
    const detector: ClosablePersonDetector = {
      detect: (frame, camera) => current.detect(frame, camera),
      close: () => {
        detectorClosed = true;
        return current.close();
      },
    };
    if (faces !== undefined && !facesInstalled) {
      const size = faceModels.reduce((sum, spec) => sum + spec.bytes, 0);
      facesLoading = true;
      downloadFaces = () => {
        print(`  Downloading face recognition (${Math.round(size / 1e6)} MB) in the background…`);
        const say = (line: string) => {
          const app = parts.app();
          if (app === undefined) print(`  ${line}`);
          else app.log(line);
        };
        void (async () => {
          try {
            for (const spec of faceModels) await ensureModel(spec, { home: parts.home });
            if (detectorClosed) return;
            const next = await load(true);
            if (detectorClosed) {
              await next.close();
              return;
            }
            const old = current;
            current = next;
            void old.close();
            facesLoading = false;
            if (faces !== undefined)
              say("face recognition ready: Varys learns your face on camera");
          } catch (error) {
            faces = undefined;
            facesLoading = false;
            // Setup leaves these models to Varys, so it is the next start that tries again.
            const why = explainNetworkError(error, faceModels[0]?.url);
            facesOff = `Telling who is on camera is off: ${why} (the next \`varys start\` tries again)`;
            say(facesOff);
          }
        })();
      };
    }
    const reported = new Set<string>();
    const settings = presenceSettings(vision.presence);
    /** Each camera's latest detection, for the verbose camera line. */
    const latest = new Map<string, PersonDetection>();
    const cameras = new Set<string>();
    // A light switched on in a dark room: someone is probably about to walk in.
    const lights = createLightWatcher({ publish: (event) => parts.bus.publish(event) });
    // Everyday things, e.g. a cat or a car: an event when one comes into view or the last leaves.
    const things = createObjectTracker({
      threshold: vision.objects.threshold,
      goneAfterMs: vision.objects.goneAfterSeconds * 1000,
    });
    thingsInView = (place) => things.inView(place);
    // Someone the user named coming into view, for routines and waits on `anna_arrived`.
    const arrivals = createArrivals();
    // A place that switches to another camera sees another room: that isn't a light coming on,
    // and what is in view there was already there.
    const cameraOf = (place: string) => parts.places.device(place, "camera")?.id;
    const placeCameras = new Map(parts.places.ids().map((place) => [place, cameraOf(place)]));
    const stopCameraMoves = parts.places.onChange(() => {
      for (const place of parts.places.ids()) {
        const camera = cameraOf(place);
        if (placeCameras.has(place) && placeCameras.get(place) === camera) continue;
        placeCameras.set(place, camera);
        lights.forget(place);
        things.forget(place);
      }
    });
    const monitor = createPresenceMonitor({
      detector,
      frames: parts.frames,
      publish: (event) => parts.bus.publish(event),
      onDetection: (deviceId, detection) => {
        for (const listener of detectionListeners) listener(deviceId, detection);
        latest.set(deviceId, detection);
        const at = Date.now();
        faces?.saw(deviceId, detection.faces ?? [], at);
        // Unlike things, always: the user named these few people to know when they come.
        for (const face of arrivals.observe(deviceId, faces?.named(deviceId, at) ?? [], at)) {
          parts.bus.publish(arrivalEvent(face, deviceId, at));
        }
        // The detector measured the picture's brightness while it had it decoded.
        if (detection.brightness !== undefined) lights.observe(deviceId, detection.brightness);
        const changes = things.observe(deviceId, detection.objects ?? [], at);
        // Only what something waits for, so a busy room doesn't flood the log and routines.
        const wanted = changes.length === 0 ? [] : (parts.app()?.waitingFor() ?? []);
        for (const change of changes) {
          const event = objectChangeEvent(change, deviceId, at);
          if (wanted.includes(event.name)) parts.bus.publish(event);
        }
      },
      // A camera that is off or not connected fails every check; mention it once, if asked.
      onError: (deviceId, error) => {
        if (parts.verbose && !reported.has(deviceId)) {
          reported.add(deviceId);
          print(`  camera ${deviceId}: ${errorMessage(error)}`);
        }
      },
      // A face lesson or a watch wants every frame it can get.
      closely: (deviceId) => detectionListeners.size > 0 || faces?.watched(deviceId) === true,
      ...settings,
    });
    // With --verbose, show what each camera sends and what the detector makes of it.
    const cameraReport = setInterval(() => {
      if (!parts.verbose) return;
      for (const deviceId of cameras) {
        const stats = parts.frameStats(deviceId);
        if (stats === undefined) continue;
        const name = parts.app()?.nameOf(deviceId) ?? deviceId;
        const seen = faces?.brief(deviceId, Date.now());
        print(
          `  camera ${describeCamera(name, stats, latest.get(deviceId), { person: vision.detector.threshold, objects: vision.objects.threshold })}${seen === undefined ? "" : `, ${seen}`}`,
        );
      }
    }, 5000);
    cameraReport.unref();
    listener = {
      label: "presence",
      watch: (deviceId) => {
        monitor.watch(deviceId);
        cameras.add(deviceId);
        return () => {
          monitor.unwatch(deviceId);
          lights.forget(deviceId);
          reported.delete(deviceId);
          cameras.delete(deviceId);
          latest.delete(deviceId);
          things.forget(deviceId);
          faces?.forget(deviceId);
        };
      },
      close: () => {
        stopCameraMoves();
        clearInterval(cameraReport);
        monitor.close();
        void detector.close();
      },
    };
    seesPeople = true;
    sees.push("person detection on");
    if (faces !== undefined) {
      sees.push(
        faces.ready()
          ? "knows your face on camera"
          : "learns your face at a camera (`varys learn face` does it now)",
      );
    }
  } catch (error) {
    faces = undefined;
    facesOff = `Person detection is off: ${errorMessage(error)}`;
    warn(facesOff);
  }

  return {
    faces: () => faces,
    people,
    facesOff: () => facesOff,
    facesLoading: () => facesLoading,
    seesPeople: () => seesPeople,
    thingsInView: (place) => thingsInView(place),
    onDetection: (each) => {
      detectionListeners.add(each);
      return () => detectionListeners.delete(each);
    },
    userSpoke: (deviceId, startedAt) => {
      const note = faces?.userSpoke(deviceId, startedAt, Date.now());
      if (note !== undefined) faceTrace(note);
    },
    downloadFaces: () => downloadFaces?.(),
    listener,
    sees,
  };
}

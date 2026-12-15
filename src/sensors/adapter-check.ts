import { defined } from "../core/defined.js";
import { writePrivateFile } from "../core/files.js";
import { errorMessage } from "../core/unknown.js";
import { HELLO_MS, startProgram, talkWith } from "./adapter-device.js";
import { type Adapter, adapterSettings, hiding, secretValues } from "./adapters.js";
import { CALL_SAMPLE_RATE, FRAME_SAMPLES } from "./call-audio.js";
import type { DeviceSessionOptions } from "./device-session.js";
import { eachLine } from "./helper-process.js";
import type { SensorStatus } from "./hub.js";
import { failureOf } from "./program-runner.js";

// Tries an adapter out before a device uses it (`varys adapters check`): runs its program and
// talks with it for a few seconds exactly as a running Varys does (adapter-device.ts), and says
// in plain lines what it sent, what Varys couldn't read, and whether it said hello, kept its
// secrets and stopped when asked. Whoever writes or sets up an adapter, person or agent, sees at
// once what Varys makes of it.

export interface CheckLine {
  level: "ok" | "warn" | "fail";
  text: string;
}

export interface CheckReport {
  /** No line failed. */
  ok: boolean;
  lines: CheckLine[];
  /** Where its last picture was saved, when it sent one. */
  picture?: string;
  /** The events it sent, each name once, in the order they first came. */
  events: string[];
}

export interface CheckOptions {
  /** The settings as given, over the adapter's defaults. */
  settings: Readonly<Record<string, unknown>>;
  /** How long it runs once it said hello. */
  seconds: number;
  /** How long it gets to say hello: as long as Varys gives it. */
  helloMs?: number;
  /** How long it gets to stop once its input closes: 5 seconds. */
  stopMs?: number;
  /** Where its last picture is saved. */
  picturePath?: string;
}

/** What the program did while it ran. */
interface Seen {
  hello?: { ms: number; protocol: number };
  status?: SensorStatus;
  /** Messages Varys took, by kind. */
  kinds: Map<string, number>;
  events: Map<string, number>;
  /** Kinds Varys doesn't know, which it skips. */
  unknown: Set<string>;
  bad: number;
  firstBad?: string;
  lastFrame?: Uint8Array;
  /** Samples of microphone sound it sent, at the call's rate, once it said how it sends it. */
  heard?: number;
  /** Where it printed a secret setting's value as it is. */
  leaked?: string;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const secondsOf = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const counted = (counts: Map<string, number>) =>
  [...counts].map(([name, count]) => `${name} (${count})`).join(", ");
const total = (counts: Map<string, number>) => [...counts.values()].reduce((a, b) => a + b, 0);
const add = (counts: Map<string, number>, name: string) =>
  counts.set(name, (counts.get(name) ?? 0) + 1);
const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;

/** A device in place of the hub's, which notes what Varys takes from the program. */
function recorder(seen: Seen): DeviceSessionOptions["sensor"] {
  const took = (kind: string) => add(seen.kinds, kind);
  return {
    status(status) {
      took("status");
      seen.status = status;
    },
    event(event) {
      took("event");
      add(seen.events, event.name);
    },
    frame(jpeg) {
      took("picture");
      seen.lastFrame = jpeg;
    },
    photo: () => took("photo"),
    photoFailed: () => took("photo-failed"),
    inUse: () => took("in-use"),
    call(peer) {
      took("audio");
      seen.heard = 0;
      peer.start({
        nextFrame: () => new Int16Array(FRAME_SAMPLES),
        heard: (samples) => {
          seen.heard = (seen.heard ?? 0) + samples.length;
        },
      });
    },
  };
}

export async function checkAdapter(adapter: Adapter, options: CheckOptions): Promise<CheckReport> {
  const lines: CheckLine[] = [];
  const say = (level: CheckLine["level"], text: string) => lines.push({ level, text });
  const seen: Seen = { kinds: new Map(), events: new Map(), unknown: new Set(), bad: 0 };
  let picture: string | undefined;
  const report = (): CheckReport => ({
    ok: !lines.some((line) => line.level === "fail"),
    lines,
    events: [...seen.events.keys()],
    ...defined({ picture }),
  });

  let settings: Record<string, unknown>;
  try {
    settings = adapterSettings(adapter.manifest, options.settings);
  } catch (error) {
    say("fail", `It can't start: it ${errorMessage(error)}.`);
    return report();
  }
  const secrets = secretValues(adapter.manifest, settings);
  const hide = hiding(secrets);
  const leaks = (text: string) => secrets.some((secret) => text.includes(secret));

  const started = Date.now();
  const child = startProgram(adapter);
  child.stdin.on("error", () => {});

  // Each wait ends once `nudge` finds what it waits for, or after `ms`.
  let nudge = () => {};
  const waitFor = (ready: () => boolean, ms?: number) =>
    new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        nudge = () => {};
        resolve();
      };
      const timer = ms === undefined ? undefined : setTimeout(done, ms);
      nudge = () => {
        if (ready()) done();
      };
      nudge();
    });

  let exit: { ms: number; how: string } | undefined;
  const ended = (how: string) => {
    exit ??= { ms: Date.now() - started, how };
    nudge();
  };
  child.once("error", (error) => ended(hide(failureOf(adapter.manifest.run, error, undefined))));
  child.once("close", (code, signal) => ended(signal === null ? `code ${code}` : `${signal}`));

  /** Why Varys would stop it, once it would. */
  let stopped: string | undefined;
  const talk = talkWith(child, {
    deviceId: "adapter-check",
    name: "Check",
    settings,
    sensor: recorder(seen),
    log: () => {},
    helloMs: options.helloMs ?? HELLO_MS,
    welcomed(protocol) {
      seen.hello = { ms: Date.now() - started, protocol };
      nudge();
    },
    misread(reason) {
      seen.bad += 1;
      seen.firstBad ??= hide(reason);
    },
    skipped: (kind) => seen.unknown.add(kind),
    stop(reason) {
      stopped ??= reason;
      child.kill("SIGKILL");
      nudge();
    },
  });

  const said: string[] = [];
  eachLine(child.stderr, (line) => {
    if (leaks(line)) seen.leaked ??= "its error output";
    said.push(hide(line));
    if (said.length > 5) said.shift();
  });
  /** The end of what it wrote last, so a secret split between two reads is still found. */
  let tail = Buffer.alloc(0);
  const keep = Math.max(0, ...secrets.map((secret) => Buffer.byteLength(secret)));
  child.stdout.on("data", (chunk: Buffer) => {
    if (keep === 0) return;
    const bytes = Buffer.concat([tail, chunk]);
    if (secrets.some((secret) => bytes.includes(secret))) seen.leaked ??= "its output";
    tail = bytes.subarray(Math.max(0, bytes.length - keep));
  });

  // Varys's own wait for hello ends this one, by stopping it.
  await waitFor(() => seen.hello !== undefined || stopped !== undefined || exit !== undefined);
  const lastWords = () => (said.length > 0 ? `: ${said.at(-1)}` : "");
  const finish = async () => {
    talk.end();
    if (exit === undefined) {
      child.kill("SIGKILL");
      // Reported once it has gone, so none of it is left running or holding its folder.
      await waitFor(() => exit !== undefined, 5000);
    }
    for (const line of said) say("ok", `It said: ${line}`);
    return report();
  };

  const { hello } = seen;
  if (hello === undefined) {
    if (stopped !== undefined) say("fail", sentence(stopped));
    else say("fail", `It stopped before saying hello (${exit?.how})${lastWords()}.`);
    lines.push(...unreadLines(seen));
    return await finish();
  }
  say("ok", `Said hello in ${secondsOf(hello.ms)}, speaking protocol ${hello.protocol}.`);

  await waitFor(() => stopped !== undefined || exit !== undefined, options.seconds * 1000);
  lines.push(...whatItSent(seen, options.seconds));
  if (seen.lastFrame !== undefined && options.picturePath !== undefined) {
    await writePrivateFile(options.picturePath, seen.lastFrame);
    picture = options.picturePath;
  }

  if (stopped !== undefined) say("fail", `Varys would start it over: ${stopped}.`);
  else if (exit !== undefined) {
    say("fail", `It stopped after ${secondsOf(exit.ms)} (${exit.how})${lastWords()}.`);
  } else {
    child.stdin.end();
    await waitFor(() => exit !== undefined, options.stopMs ?? 5000);
    if (exit === undefined)
      say("warn", "It kept running after its input closed; it should stop then.");
    else say("ok", "Stopped when its input closed.");
  }
  return await finish();
}

/** What it wrote that Varys can't read, if anything. */
function unreadLines(seen: Seen): CheckLine[] {
  if (seen.bad === 0) return [];
  return [
    {
      level: "warn",
      text: `Wrote ${plural(seen.bad, "message")} Varys can't read; the first: ${seen.firstBad}.`,
    },
  ];
}

/** What it sent once welcomed, in plain lines. */
function whatItSent(seen: Seen, seconds: number): CheckLine[] {
  const lines: CheckLine[] = [];
  const say = (level: CheckLine["level"], text: string) => lines.push({ level, text });
  const { status, events, heard } = seen;

  if (status === undefined) say("warn", "It never said what it has (a status message).");
  else {
    const has = (["camera", "microphone", "speaker"] as const).filter((part) => status[part]);
    const listed =
      status.events === undefined ? "" : `, and events ${status.events.join(", ") || "none"}`;
    say(
      "ok",
      `Says it has ${has.length > 0 ? has.join(", ") : "no camera, microphone or speaker"}${listed}.`,
    );
  }
  const sent = total(seen.kinds);
  say(
    "ok",
    sent === 0 ? "Sent nothing else." : `Sent ${plural(sent, "message")}: ${counted(seen.kinds)}.`,
  );
  if (seen.unknown.size > 0) {
    say("ok", `Sent kinds Varys doesn't know, which it skips: ${[...seen.unknown].join(", ")}.`);
  }
  lines.push(...unreadLines(seen));
  if (seen.lastFrame === undefined && status?.camera === true) {
    say("warn", `It says it has a camera but sent no picture in ${seconds} s.`);
  }
  if (events.size > 0) {
    say("ok", `Sent ${plural(total(events), "event")}: ${counted(events)}.`);
    const surprise = [...events.keys()].filter((name) => !(status?.events ?? []).includes(name));
    if (surprise.length > 0) {
      say(
        "warn",
        `Its status doesn't list ${surprise.join(", ")} in events, so agents won't expect it.`,
      );
    }
  }
  if (heard !== undefined) {
    say("ok", `Sent ${(heard / CALL_SAMPLE_RATE).toFixed(1)} s of microphone sound.`);
  } else if (status?.microphone === true) {
    say("warn", "It says it has a microphone but never sent an audio message.");
  }
  if (seen.leaked !== undefined)
    say("fail", `It printed a secret setting's value on ${seen.leaked}.`);
  return lines;
}

import { spawn } from "node:child_process";
import { writePrivateFile } from "../core/files.js";
import { errorMessage } from "../core/unknown.js";
import { createStreamReader, encodeLine } from "./adapter-stream.js";
import { type Adapter, adapterSettings, secretValues } from "./adapters.js";
import { isUnknownBinary, sensorBinaryMessage } from "./binary.js";
import { eachLine } from "./helper-process.js";
import {
  DEVICE_PROTOCOL,
  isUnknownMessage,
  type SensorUpdateMessage,
  sensorUpdateMessage,
} from "./protocol.js";

// Tries an adapter out before a device uses it (`varys adapters check`): runs its program as
// Varys does, plays Varys for a few seconds, and says in plain lines what it sent, what Varys
// couldn't read, and whether it said hello, kept its secrets and stopped when asked. Whoever
// writes or sets up an adapter, person or agent, sees at once what Varys makes of it.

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
  /** How long it gets to say hello: 10 seconds, as Varys gives it. */
  helloMs?: number;
  /** How long it gets to stop once its input closes: 5 seconds. */
  stopMs?: number;
  /** Where its last picture is saved. */
  picturePath?: string;
}

/** What the program did while it ran. */
interface Seen {
  hello?: { ms: number; protocol: number };
  status?: Extract<SensorUpdateMessage, { type: "status" }>;
  /** Messages Varys can read, by kind. */
  kinds: Map<string, number>;
  events: Map<string, number>;
  /** Kinds Varys doesn't know, which it skips. */
  unknown: Set<string>;
  bad: number;
  firstBad?: string;
  lastFrame?: Uint8Array;
  audio?: { rate: number; samples: number };
  /** Where it printed a secret setting's value as it is. */
  leaked?: string;
}

/** Varys starts over a program that writes this many messages it can't read. */
const MAX_BAD_MESSAGES = 20;

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const secondsOf = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const counted = (counts: Map<string, number>) =>
  [...counts].map(([name, count]) => `${name} (${count})`).join(", ");
const total = (counts: Map<string, number>) => [...counts.values()].reduce((a, b) => a + b, 0);
const add = (counts: Map<string, number>, name: string) =>
  counts.set(name, (counts.get(name) ?? 0) + 1);

export async function checkAdapter(adapter: Adapter, options: CheckOptions): Promise<CheckReport> {
  const lines: CheckLine[] = [];
  const say = (level: CheckLine["level"], text: string) => lines.push({ level, text });
  const seen: Seen = { kinds: new Map(), events: new Map(), unknown: new Set(), bad: 0 };
  let picture: string | undefined;
  const report = (): CheckReport => ({
    ok: !lines.some((line) => line.level === "fail"),
    lines,
    events: [...seen.events.keys()],
    ...(picture === undefined ? {} : { picture }),
  });

  const { manifest } = adapter;
  let settings: Record<string, unknown>;
  try {
    settings = adapterSettings(manifest, options.settings);
  } catch {
    const missing = Object.entries(manifest.settings ?? {})
      .filter(([key, about]) => about.required === true && options.settings[key] === undefined)
      .map(([key]) => `--${key}`);
    say("fail", `It can't start without ${missing.join(" and ")}.`);
    return report();
  }
  const secrets = secretValues(manifest, settings);
  const hide = (text: string) =>
    secrets.reduce((clean, secret) => clean.split(secret).join("***"), text);
  const leaks = (text: string) => secrets.some((secret) => text.includes(secret));

  const [program = "", ...args] = manifest.run;
  const started = Date.now();
  const child = spawn(program === "node" ? process.execPath : program, args, {
    cwd: adapter.folder,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const send = (message: unknown) => {
    if (child.stdin.writable) child.stdin.write(encodeLine(message));
  };
  child.stdin.on("error", () => {});

  // Each wait ends early once `nudge` finds what it waits for.
  let nudge = () => {};
  const waitFor = (ms: number, ready: () => boolean) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        nudge = () => {};
        resolve();
      }, ms);
      nudge = () => {
        if (!ready()) return;
        clearTimeout(timer);
        nudge = () => {};
        resolve();
      };
      nudge();
    });

  let exit: { ms: number; how: string } | undefined;
  const ended = (how: string) => {
    exit ??= { ms: Date.now() - started, how };
    nudge();
  };
  child.once("error", (error) => ended(hide(errorMessage(error))));
  child.once("close", (code, signal) => ended(signal === null ? `code ${code}` : `${signal}`));

  const said: string[] = [];
  eachLine(child.stderr, (line) => {
    if (leaks(line)) seen.leaked ??= "its error output";
    said.push(hide(line));
    if (said.length > 5) said.shift();
  });
  const reader = readMessages(seen, () => nudge());
  /** The end of what it wrote last, so a secret split between two reads is still found. */
  let tail = Buffer.alloc(0);
  const keep = Math.max(0, ...secrets.map((secret) => Buffer.byteLength(secret)));
  child.stdout.on("data", (chunk: Buffer) => {
    if (keep > 0) {
      const bytes = Buffer.concat([tail, chunk]);
      if (secrets.some((secret) => bytes.includes(secret))) seen.leaked ??= "its output";
      tail = bytes.subarray(Math.max(0, bytes.length - keep));
    }
    reader.push(chunk, Date.now() - started);
  });

  const helloMs = options.helloMs ?? 10_000;
  await waitFor(helloMs, () => seen.hello !== undefined || exit !== undefined);
  const lastWords = () => (said.length > 0 ? `: ${said.at(-1)}` : "");
  const finish = () => {
    if (exit === undefined) child.kill("SIGKILL");
    for (const line of said) say("ok", `It said: ${line}`);
    return report();
  };

  const { hello } = seen;
  if (hello === undefined) {
    say(
      "fail",
      exit === undefined
        ? `It didn't say hello within ${secondsOf(helloMs)}.`
        : `It stopped before saying hello (${exit.how})${lastWords()}.`,
    );
    return finish();
  }
  if (hello.protocol > DEVICE_PROTOCOL) {
    send({ type: "rejected", reason: "unsupported-protocol", protocol: DEVICE_PROTOCOL });
    say(
      "fail",
      `It speaks device protocol ${hello.protocol}; this Varys speaks ${DEVICE_PROTOCOL}.`,
    );
    return finish();
  }
  say("ok", `Said hello in ${secondsOf(hello.ms)}, speaking protocol ${hello.protocol}.`);
  send({
    type: "welcome",
    protocol: DEVICE_PROTOCOL,
    deviceId: "adapter-check",
    name: "Check",
    settings,
  });

  await waitFor(options.seconds * 1000, () => exit !== undefined);
  for (const line of whatItSent(seen, options.seconds)) lines.push(line);
  if (seen.lastFrame !== undefined && options.picturePath !== undefined) {
    await writePrivateFile(options.picturePath, seen.lastFrame);
    picture = options.picturePath;
  }

  if (exit !== undefined) {
    say("fail", `It stopped after ${secondsOf(exit.ms)} (${exit.how})${lastWords()}.`);
  } else {
    child.stdin.end();
    await waitFor(options.stopMs ?? 5000, () => exit !== undefined);
    if (exit === undefined)
      say("warn", "It kept running after its input closed; it should stop then.");
    else say("ok", "Stopped when its input closed.");
  }
  return finish();
}

/** Reads what the program writes into `seen`, checking each message as Varys does. */
function readMessages(seen: Seen, helloCame: () => void) {
  let now = 0;
  const misread = (reason: string) => {
    seen.bad += 1;
    seen.firstBad ??= reason;
  };
  const reader = createStreamReader({
    problem: misread,
    binary(bytes) {
      if (seen.hello === undefined) return misread("a picture or sound before its hello");
      const parsed = sensorBinaryMessage.safeParse(bytes);
      if (!parsed.success) {
        if (isUnknownBinary(bytes)) seen.unknown.add(`binary kind ${bytes[0]}`);
        else misread("a binary message that isn't a JPEG picture, sound or photo");
        return;
      }
      const message = parsed.data;
      add(seen.kinds, message.kind === "frame" ? "picture" : message.kind);
      if (message.kind === "frame") seen.lastFrame = message.jpeg;
      else if (message.kind === "audio") {
        if (seen.audio === undefined) misread("sound before its audio message");
        else seen.audio.samples += message.samples.length;
      }
    },
    json(message) {
      const type = (message as { type?: unknown } | null)?.type;
      if (seen.hello === undefined) {
        if (type !== "hello") return misread("something before its hello");
        const protocol = (message as { protocol?: unknown }).protocol;
        seen.hello = {
          ms: now,
          protocol: typeof protocol === "number" ? protocol : DEVICE_PROTOCOL,
        };
        return helloCame();
      }
      const parsed = sensorUpdateMessage.safeParse(message);
      if (!parsed.success) {
        if (isUnknownMessage(message)) return void seen.unknown.add(String(type));
        const issue = parsed.error.issues[0];
        const where = issue?.path.join(".") || "it";
        return misread(
          `${typeof type === "string" ? `a ${type} message` : "a message without a type"} (${where}: ${issue?.message ?? "wrong"})`,
        );
      }
      const update = parsed.data;
      add(seen.kinds, update.type);
      if (update.type === "status") seen.status = update;
      else if (update.type === "event") add(seen.events, update.name);
      else if (update.type === "audio") seen.audio = { rate: update.sampleRate, samples: 0 };
    },
  });
  return {
    push(chunk: Buffer, ms: number) {
      now = ms;
      reader.push(chunk);
    },
  };
}

/** What it sent once welcomed, in plain lines. */
function whatItSent(seen: Seen, seconds: number): CheckLine[] {
  const lines: CheckLine[] = [];
  const say = (level: CheckLine["level"], text: string) => lines.push({ level, text });
  const { status, events, audio } = seen;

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
  if (seen.bad > 0) {
    const over = seen.bad >= MAX_BAD_MESSAGES;
    say(
      over ? "fail" : "warn",
      `Wrote ${plural(seen.bad, "message")} Varys can't read; the first: ${seen.firstBad}.${over ? ` Varys starts it over after ${MAX_BAD_MESSAGES}.` : ""}`,
    );
  }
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
  if (audio !== undefined) {
    say(
      "ok",
      `Sent ${(audio.samples / audio.rate).toFixed(1)} s of microphone sound at ${audio.rate} Hz.`,
    );
  } else if (status?.microphone === true) {
    say("warn", "It says it has a microphone but never sent an audio message.");
  }
  if (seen.leaked !== undefined)
    say("fail", `It printed a secret setting's value on ${seen.leaked}.`);
  return lines;
}

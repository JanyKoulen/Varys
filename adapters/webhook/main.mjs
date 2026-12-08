// The webhook adapter: anything that can call a web address tells Varys something happened.
// Varys starts it and speaks device protocol 1 with it over stdin and stdout; it listens on the
// home network and turns each request into an event, with a picture if one comes or is set up.
//
//   curl -X POST -H "Authorization: Bearer $TOKEN" -d "pressed twice" \
//     http://<computer>:8790/event/doorbell_pressed
//
// stdout is the protocol only; what a person should read goes to stderr, one line each.

import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

const maxBody = 1.5 * 1024 * 1024;
const maxPicture = 1024 * 1024;
const maxData = 2000;
const perSecond = 5;
const shortestToken = 16;
// Wrong tokens one address may try in a minute before it has to wait out the rest of it.
const wrongPerMinute = 10;
// The most addresses whose wrong tokens are counted at once.
const maxCounted = 1000;
// Varys's own events, which no device may send.
const reserved =
  "user_said person_entered person_left agent_notification schedule schedule_tick custom";

// The most event names a status may list.
const maxEvents = 32;

/** @param {string} line */
const log = (line) => process.stderr.write(`${line}\n`);
/** @param {Record<string, unknown>} message */
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
/**
 * @param {unknown} name
 * @returns {name is string}
 */
const isName = (name) =>
  typeof name === "string" &&
  /^[a-z][a-z0-9_-]{0,63}$/.test(name) &&
  !reserved.split(" ").includes(name);
/** @param {Buffer} bytes */
const isJpeg = (bytes) =>
  bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;

// What Varys sends on stdin: JSON lines, and a binary message's bytes to step over.
let pending = Buffer.alloc(0);
let skip = 0;
let started = false;
process.stdin.on("data", (chunk) => {
  pending = Buffer.concat([pending, chunk]);
  for (;;) {
    if (skip > 0) {
      const dropped = Math.min(skip, pending.length);
      pending = pending.subarray(dropped);
      skip -= dropped;
      if (skip > 0) return;
    }
    const end = pending.indexOf(10);
    if (end < 0) return;
    const line = pending.subarray(0, end).toString("utf8");
    pending = pending.subarray(end + 1);
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (message?.type === "binary" && Number.isSafeInteger(message.bytes) && message.bytes > 0) {
      skip = message.bytes;
    } else if (message?.type === "welcome" && !started) {
      started = true;
      start(message.settings ?? {});
    } else if (message?.type === "rejected") {
      log(`Varys turned the adapter away: ${String(message.reason ?? "no reason given")}`);
      process.exit(1);
    }
  }
});
process.stdin.on("end", () => process.exit(0));
// Varys went away without closing stdin first.
process.stdout.on("error", () => process.exit(0));
send({ type: "hello", protocol: 1 });

/**
 * The settings as config.json holds them, or as text from the command line.
 * @param {Record<string, unknown>} settings
 */
function readSettings(settings) {
  const port = Number(settings.port ?? 8790);
  const { picture } = settings;
  // A token of digits alone arrives from the command line as a number.
  const token = typeof settings.token === "number" ? String(settings.token) : settings.token;
  let { events, pictureHeaders } = settings;
  if (typeof events === "string") events = events.split(/[\s,]+/).filter(Boolean);
  if (typeof pictureHeaders === "string") {
    try {
      pictureHeaders = JSON.parse(pictureHeaders);
    } catch {}
  }
  /** @type {(problem: string) => never} */
  const fail = (problem) => {
    log(`Can't start: ${problem}.`);
    process.exit(1);
  };
  // 0 takes any free port, which the log names: for a check while another copy runs.
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    fail("port must be a number from 1 to 65535");
  }
  if (typeof token !== "string" || token.length === 0) fail("the token setting is missing");
  if (token.length < shortestToken) {
    fail(
      `the token must be at least ${shortestToken} characters; make one with: openssl rand -hex 16`,
    );
  }
  if (events !== undefined && !(Array.isArray(events) && events.every(isName))) {
    fail("events must be a list of event names, such as doorbell_pressed");
  }
  if (picture !== undefined && (typeof picture !== "string" || !/^https?:\/\//.test(picture))) {
    fail("picture must be an http or https address");
  }
  const headers = pictureHeaders ?? {};
  if (
    typeof headers !== "object" ||
    headers === null ||
    !Object.values(headers).every((v) => typeof v === "string")
  ) {
    fail("pictureHeaders must be header names with text values");
  }
  return {
    port,
    token,
    /** @type {string[] | undefined} */ events,
    /** @type {string | undefined} */ picture,
    headers: /** @type {Record<string, string>} */ (headers),
  };
}

/** @param {Record<string, unknown>} given */
function start(given) {
  const { port, token, events, picture, headers } = readSettings(given);

  // Hashing both sides gives equal lengths, so the comparison takes the same time either way.
  const key = createHash("sha256").update(token).digest();
  /** @param {string | undefined} given */
  const rightToken = (given) =>
    typeof given === "string" && timingSafeEqual(createHash("sha256").update(given).digest(), key);

  /** @type {number[]} */
  const recent = [];
  /**
   * Wrong tokens by the address they came from, counted from the first in the last minute.
   * @type {Map<string, { count: number, since: number }>}
   */
  const wrong = new Map();
  /** @type {Promise<unknown>} */
  let queue = Promise.resolve();

  const server = createServer((request, response) => {
    /**
     * @param {number} code
     * @param {Record<string, unknown>} body
     */
    const answer = (code, body) => {
      response.writeHead(code, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    const url = new URL(request.url ?? "/", "http://adapter");
    const now = Date.now();
    const address = request.socket.remoteAddress ?? "";
    const tries = wrong.get(address);
    if (tries !== undefined && now - tries.since > 60_000) wrong.delete(address);
    else if (tries !== undefined && tries.count >= wrongPerMinute) {
      return answer(429, { error: "Too many wrong tokens; try again in a minute" });
    }
    const bearer = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
    if (!rightToken(bearer ?? url.searchParams.get("token") ?? undefined)) {
      const counted = wrong.get(address);
      if (counted === undefined) {
        // The oldest address counted makes room for a new one.
        if (wrong.size >= maxCounted) wrong.delete(wrong.keys().next().value ?? "");
        wrong.set(address, { count: 1, since: now });
      } else counted.count += 1;
      return answer(401, { error: "Needs the token" });
    }
    // Counted once the token is right, so calls without it can't hold back the real ones.
    while (recent.length > 0 && (recent[0] ?? 0) < now - 1000) recent.shift();
    if (recent.length >= perSecond) return answer(429, { error: "Too many requests; slow down" });
    recent.push(now);
    if (request.method !== "GET" && request.method !== "POST") {
      return answer(405, { error: "Use GET or POST" });
    }
    if (url.pathname === "/health") return answer(200, { ok: true });
    const name = /^\/event\/([^/]+)$/.exec(url.pathname)?.[1];
    if (name === undefined) return answer(404, { error: "Call /event/<name>" });
    if (!isName(name)) {
      return answer(400, { error: "An event name is lowercase letters, digits, _ or -" });
    }
    if (events !== undefined && !events.includes(name)) {
      return answer(404, { error: "This event isn't one the adapter was set up for" });
    }

    const tooLarge = () => {
      answer(413, { error: "The body is too large" });
      response.on("finish", () => request.destroy());
    };
    if (Number(request.headers["content-length"] ?? 0) > maxBody) return tooLarge();
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    request.on("error", () => {});
    request.on("data", (chunk) => {
      if (size > maxBody) return;
      size += chunk.length;
      if (size > maxBody) tooLarge();
      else chunks.push(chunk);
    });
    request.on("end", () => {
      if (size > maxBody) return;
      const body = Buffer.concat(chunks);
      const type = (request.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
      let data = url.searchParams.get("data") ?? undefined;
      /** @type {Buffer | undefined} */
      let photo;
      if (type === "image/jpeg") photo = body;
      else if (type === "application/json") {
        let parsed;
        try {
          parsed = JSON.parse(body.toString("utf8"));
        } catch {
          return answer(400, { error: "The body isn't JSON" });
        }
        /** @param {unknown} value */
        const text = (value) => value === undefined || typeof value === "string";
        if (!text(parsed?.data) || !text(parsed?.picture)) {
          return answer(400, { error: "data must be text, and picture a base64 JPEG" });
        }
        data = parsed?.data ?? data;
        if (parsed?.picture !== undefined) photo = Buffer.from(parsed.picture, "base64");
      } else if (body.length > 0) data = body.toString("utf8");
      if (photo !== undefined && (!isJpeg(photo) || photo.length > maxPicture)) {
        return answer(400, { error: "The picture must be a JPEG of at most 1 MB" });
      }
      data = data?.trim().slice(0, maxData) || undefined;

      const from = (request.socket.remoteAddress ?? "somewhere").replace(/^::ffff:/, "");
      log(`${name} from ${from}`);
      answer(202, { ok: true, event: name });
      // One at a time, so a picture always lands right before its own event.
      queue = queue.then(async () => {
        const frame = photo ?? (picture === undefined ? undefined : await snapshot());
        if (frame !== undefined) {
          send({ type: "binary", bytes: frame.length + 1 });
          process.stdout.write(Buffer.concat([Buffer.from([1]), frame]));
        }
        send({ type: "event", name, ...(data === undefined ? {} : { data }) });
      });
      queue = queue.catch((error) => log(`Couldn't pass ${name} on: ${error.message}`));
    });
  });

  // A user name and password in the address go in a header, which is how fetch takes them.
  const address = new URL(picture ?? "http://unset");
  /** @type {Record<string, string>} */
  const login =
    address.username === ""
      ? {}
      : {
          authorization: `Basic ${Buffer.from(
            `${decodeURIComponent(address.username)}:${decodeURIComponent(address.password)}`,
          ).toString("base64")}`,
        };
  address.username = "";
  address.password = "";

  async function snapshot() {
    try {
      const reply = await fetch(address, {
        headers: { ...login, ...headers },
        signal: AbortSignal.timeout(5000),
      });
      if (!reply.ok) throw new Error(`the camera answered ${reply.status}`);
      const parts = [];
      let size = 0;
      for await (const part of reply.body ?? []) {
        size += part.length;
        if (size > maxPicture) throw new Error("the picture is larger than 1 MB");
        parts.push(part);
      }
      const bytes = Buffer.concat(parts);
      if (!isJpeg(bytes)) throw new Error("the picture isn't a JPEG");
      return bytes;
    } catch (error) {
      const why =
        error instanceof Error && error.name === "TimeoutError"
          ? "the camera took over 5 seconds"
          : String(error instanceof Error ? error.message : error);
      log(`Sent the event without a picture: ${why}`);
      return undefined;
    }
  }

  server.on("error", (/** @type {NodeJS.ErrnoException} */ error) => {
    const taken = error.code === "EADDRINUSE";
    log(taken ? `Port ${port} is taken; pick another in the settings.` : error.message);
    process.exit(1);
  });
  server.listen(port, "0.0.0.0", () => {
    const { port: listening } = /** @type {import("node:net").AddressInfo} */ (server.address());
    log(`Listening for events on port ${listening}`);
    // Nothing to watch, hear or play through; only events, and pictures that come with them.
    // Said once it listens, so whoever reads it can call it right away.
    // Varys can't read a status that lists more; the rest still come through.
    const listed = events?.slice(0, maxEvents);
    send({ type: "status", camera: false, microphone: false, speaker: false, events: listed });
  });
}

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { z } from "zod";
import type {
  AgentInfo,
  AgentStatus,
  CheckIn,
  HookOrigin,
  StatusUpdate,
} from "../chats/agent-registry.js";
import type { Urgency } from "../chats/switchboard.js";
import { customEventNameProblem } from "../core/events.js";
import { writePrivateFile } from "../core/files.js";
import type { VarysPaths } from "../core/paths.js";
import { errorMessage } from "../core/unknown.js";
import type { LessonResult, LessonUpdate } from "../senses/lessons.js";
import type { Choice, PlaceState, PoolDevice, Role } from "../server/places.js";
import {
  type ApproveResponse,
  agentsRequestSchema,
  allowedRequestSchema,
  approveRequestSchema,
  askRequestSchema,
  cancelWhenRequestSchema,
  checkInRequestSchema,
  checkOutRequestSchema,
  controlFilePath,
  emitRequestSchema,
  handOffRequestSchema,
  type LearnRequest,
  type LookRequest,
  learnRequestSchema,
  lookNoteHeader,
  lookRequestSchema,
  type NearbyDevice,
  type NowRequest,
  notifyRequestSchema,
  nowRequestSchema,
  type ObserveResponse,
  observeRequestSchema,
  openChatRequestSchema,
  type PairResponse,
  type PhotoResponse,
  renameRequestSchema,
  type SayResponse,
  type ScreenRequest,
  type SensorsResponse,
  type StatusResponse,
  type Still,
  sayRequestSchema,
  screenRequestSchema,
  shareRequestSchema,
  statusRequestSchema,
  tellRequestSchema,
  typedRequestSchema,
  useRequestSchema,
  type ViewState,
  type WatchState,
  type WhenRequest,
  whenRequestSchema,
} from "./control-protocol.js";

// The control endpoint: a small HTTP server on 127.0.0.1 inside the running Varys, which the
// command line (`varys say`, `varys ask`, ...) and the MCP server reach it through. It writes its
// port and a random token to `~/.varys/control.json`; every request needs that token and must come
// from this computer. Each request is checked against control-protocol.ts and answered by the app's
// `ControlHandlers`.

export interface ControlHandlers {
  /** Resolves once said, or with why an agent's line waits, when it does. */
  say(
    text: string,
    deviceId?: string,
    agent?: AgentInfo,
    urgency?: Urgency,
  ): Promise<SayResponse["held"] | undefined>;
  /** Resolves with a JPEG: the live frame, a sharp still, or the frame from when the user spoke. */
  look(deviceId?: string, options?: Pick<LookRequest, "sharp" | "spoke">): Promise<Still>;
  /** Takes one full-quality photo and saves it as a file; rejects when there's no camera. */
  photo?(deviceId?: string): Promise<PhotoResponse>;
  /** Speaks the question and resolves with the transcript of the spoken answer. */
  ask(
    question: string,
    options: {
      deviceId?: string;
      from?: string;
      exact?: boolean;
      /**
       * Only an answer in the user's voice counts, once Varys knows it: one in another voice, or
       * too far away to tell, is no answer.
       */
      yours?: boolean;
      timeoutMs: number;
      /** Aborted when the asker hangs up, e.g. its run ended. */
      signal?: AbortSignal;
      agent?: AgentInfo;
    },
  ): Promise<string>;
  /**
   * Asks the user out loud whether a session may use a tool. Unclear when nobody answered or
   * `signal` aborted, e.g. the user answered on screen.
   */
  approve(
    request: z.output<typeof approveRequestSchema>,
    signal: AbortSignal,
  ): Promise<ApproveResponse>;
  /**
   * Whether a tool call is the retry of a step auto mode stopped and the user then allowed out
   * loud. A yes lets one call through.
   */
  allowed(request: z.output<typeof allowedRequestSchema>): Promise<boolean>;
  /** Passes the user's words to a running session; resolves with what happened, in a sentence. */
  /** `run` is the id of the run of Varys's own that passes the words on, if one does. */
  tell(text: string, to?: string, talk?: boolean, run?: string): Promise<string>;
  /** Resolves with the session's current name. */
  checkIn(checkIn: CheckIn): Promise<string>;
  checkOut(id: string | undefined, origin: HookOrigin): Promise<void>;
  /** Resolves with a note handing the turn back, at the end of one, when Varys has one. */
  status(update: StatusUpdate): Promise<StatusResponse | undefined>;
  /** Open sessions; with `withinMs`, every session active that recently, ended ones too. */
  agents(withinMs?: number): Promise<AgentStatus[]>;
  /** Resolves with the old name, or undefined when no agent fits. */
  rename(agent: string, name: string): Promise<string | undefined>;
  notify(source: string, message: string): Promise<void>;
  /** Publishes a custom event; rejects a name Varys can't use. */
  emit(request: { name: string; data?: string; source?: string; deviceId?: string }): Promise<void>;
  /**
   * Waits once for an event; rejects one Varys can't wait for. With `sendOk` it first asks the
   * user out loud, until `signal` aborts, e.g. the caller hung up.
   */
  when(request: WhenRequest, signal?: AbortSignal): Promise<WatchState>;
  /** What Varys is waiting for. */
  watches(): Promise<WatchState[]>;
  /** Stops waiting for an event; resolves with what it stopped, empty when it waited for none. */
  cancelWhen?(event: string): Promise<WatchState[]>;
  /** The live picture of the moment, in one place or every place; throws for an unknown place. */
  now?(request: NowRequest): Promise<string>;
  /**
   * Watches a place for a while and says what happened, with a few key frames; `signal`
   * aborts when the caller hangs up. Throws for an unknown place or nothing to watch with.
   */
  observe?(
    request: { place?: string; screen?: boolean; seconds: number; frames: number },
    signal: AbortSignal,
  ): Promise<ObserveResponse>;
  /** Picks the device for a role, or automatic without one. */
  use(role: Role, device?: string, place?: string): Promise<Choice>;
  /** Says a speaker is one others use too, or the user's own. */
  share?(device: string, shared: boolean): Promise<{ device: PoolDevice; shared: boolean }>;
  /** Each place with the device picked and used for each role. */
  places(): Promise<PlaceState[]>;
  /** Devices found on the network that the user hasn't added yet, such as cameras. */
  nearby?(): Promise<NearbyDevice[]>;
  /** Ends open conversations and forgets the agent's conversation so far. */
  reset(): Promise<void>;
  /**
   * Closes the process holding today's chat, unless it is answering, so another app can open
   * it. False while it answers.
   */
  letGo?(): Promise<boolean>;
  /** Which devices are connected and whether their camera and microphone are on. */
  sensors?(): Promise<SensorsResponse["devices"]>;
  /** What the terminal view shows right now. */
  view?(): ViewState;
  /** One-time links to pair a phone, for the terminal view's QR code. */
  pair?(): PairResponse;
  /** Runs a request in a project's folder; resolves with what to tell the user meanwhile. */
  handOff?(project: string, request: string, sameChat?: boolean, name?: string): Promise<string>;
  /**
   * Opens a new chat the user drives, with the request typed in, for what Varys's own runs can't
   * do, e.g. computer use; resolves with what to tell the user.
   */
  openChat?(request: string): Promise<string>;
  /** Does moves on this computer's screen in order; resolves with what happened. */
  screen?(steps: ScreenRequest["steps"], behind?: string): Promise<string>;
  /** Gives today's chat words the user typed; resolves with its answer. */
  typed?(text: string, signal: AbortSignal): Promise<string>;
  /**
   * Learns the user's voice or face now, calling `onUpdate` as it goes; `signal` stops it.
   * Rejects when Varys can't learn it now, e.g. no camera is on.
   */
  learn?(
    request: LearnRequest,
    onUpdate: (update: LessonUpdate) => void,
    signal: AbortSignal,
  ): Promise<LessonResult>;
  /** Stops Varys, as Ctrl+C where it runs does. */
  stop?(): void;
}

export interface ControlServer {
  port: number;
  close(): Promise<void>;
}

const maxBodyBytes = 16 * 1024;
/** How often the view's stream checks for a change to send. */
const viewEveryMs = 100;
const loopback = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > maxBodyBytes) {
      throw new HttpError(413, "request body is too large");
    }
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new HttpError(400, "request body is not JSON");
  }
}

function parse<T extends z.ZodType>(schema: T, body: unknown): z.output<T> {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new HttpError(400, result.error.issues.map((issue) => issue.message).join("; "));
  }
  return result.data;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

/** Starts a stream of JSON lines, one per `write`, until the caller hangs up or it ends. */
function jsonLines(response: ServerResponse): (value: unknown) => void {
  response.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
  return (value) => response.write(`${JSON.stringify(value)}\n`);
}

/** One request to a route: its JSON body, and a signal that aborts when the caller hangs up. */
interface Call {
  body: unknown;
  hungUp: AbortSignal;
  response: ServerResponse;
}

/** A route that wrote its own response, such as an image or a stream of lines. */
const answered = Symbol("answered");

/** Answers a call with the JSON to send back, or `answered` when it sent the response itself. */
type Route = (call: Call) => Promise<unknown>;

/** A route whose body must fit `schema`; a body that doesn't is the caller's mistake (400). */
function route<S extends z.ZodType>(
  schema: S,
  answer: (input: z.output<S>, call: Call) => unknown,
): Route {
  return async (call) => answer(parse(schema, call.body), call);
}

/** A handler failing here is the caller's to fix, such as an unknown device, not Varys's (500). */
async function theirs<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw new HttpError(400, errorMessage(error));
  }
}

/** A handler this Varys may not have; without it, the endpoint isn't there. */
function present<T>(handler: T | undefined): T {
  if (handler === undefined) throw new HttpError(404, "unknown endpoint");
  return handler;
}

/** Every endpoint, by path, each on top of a handler. All take POST with a JSON body. */
function routes(handlers: ControlHandlers, views: Set<ServerResponse>): Record<string, Route> {
  const done = {};
  return {
    "/say": route(sayRequestSchema, async ({ text, deviceId, agent, urgency }) => {
      const held = await handlers.say(text, deviceId, agent, urgency);
      return held === undefined ? done : { held };
    }),
    "/look": route(lookRequestSchema, async ({ deviceId, sharp, spoke }, { response }) => {
      const { jpeg, note } = await handlers.look(deviceId, { sharp, spoke });
      response.writeHead(200, {
        "content-type": "image/jpeg",
        "cache-control": "no-store",
        ...(note === undefined ? {} : { [lookNoteHeader]: encodeURIComponent(note) }),
      });
      response.end(jpeg);
      return answered;
    }),
    "/photo": route(lookRequestSchema, ({ deviceId }) => {
      if (handlers.photo === undefined) throw new HttpError(404, "Varys can't take photos here");
      return handlers.photo(deviceId);
    }),
    // A run that ends mid-question hangs up; stop listening for it then.
    "/ask": route(askRequestSchema, async (request, { hungUp }) => {
      const { question, deviceId, from, exact, timeoutMs, agent } = request;
      const answer = await handlers.ask(question, {
        timeoutMs,
        signal: hungUp,
        deviceId,
        from,
        ...(exact === true ? { exact } : {}),
        agent,
      });
      return { answer };
    }),
    // The hook stops waiting when the user answers on screen; stop asking then.
    "/approve": route(approveRequestSchema, (approval, { hungUp }) =>
      handlers.approve(approval, hungUp),
    ),
    "/allowed": route(allowedRequestSchema, async (request) => ({
      allowed: await handlers.allowed(request),
    })),
    "/tell": route(tellRequestSchema, async ({ text, to, talk, run }) => ({
      result: await handlers.tell(text, to, talk, run),
    })),
    "/checkin": route(checkInRequestSchema, async (checkIn) => ({
      name: await handlers.checkIn(checkIn),
    })),
    "/checkout": route(checkOutRequestSchema, async ({ id, ...origin }) => {
      await handlers.checkOut(id, origin);
      return done;
    }),
    "/status": route(statusRequestSchema, async (update) => {
      return (await handlers.status(update)) ?? done;
    }),
    "/agents": route(agentsRequestSchema, async ({ withinMs }) => ({
      agents: await handlers.agents(withinMs),
    })),
    "/rename": route(renameRequestSchema, async ({ agent, name }) => {
      const renamed = await handlers.rename(agent, name);
      return renamed === undefined ? done : { renamed };
    }),
    "/sensors": async () => ({ devices: (await handlers.sensors?.()) ?? [] }),
    "/use": route(useRequestSchema, ({ role, device, place }) =>
      theirs(() => handlers.use(role, device, place)),
    ),
    "/share": route(shareRequestSchema, ({ device, shared }) =>
      theirs(() => present(handlers.share)(device, shared)),
    ),
    "/places": async () => ({ places: await handlers.places() }),
    "/nearby": async () => ({ devices: (await handlers.nearby?.()) ?? [] }),
    "/view": async ({ response }) => {
      const view = present(handlers.view);
      // One JSON line per change, until the viewer hangs up.
      jsonLines(response);
      let sent = "";
      const send = () => {
        let line: string;
        try {
          line = JSON.stringify(view());
        } catch {
          // A view that can't be drawn ends the stream, rather than Varys; the viewer reconnects.
          response.end();
          return;
        }
        if (line === sent) return;
        // A viewer that stopped reading, e.g. suspended with Ctrl+Z, gets the latest state once it
        // reads again, rather than every state in between piling up here.
        if (response.writableNeedDrain) return;
        sent = line;
        response.write(`${line}\n`);
      };
      send();
      const timer = setInterval(send, viewEveryMs);
      views.add(response);
      response.on("close", () => {
        clearInterval(timer);
        views.delete(response);
      });
      return answered;
    },
    "/pair": async () => present(handlers.pair)(),
    "/handoff": route(handOffRequestSchema, async ({ project, request, sameChat, name }) => ({
      text: await present(handlers.handOff)(project, request, sameChat === true, name),
    })),
    "/open-chat": route(openChatRequestSchema, async ({ request }) => ({
      text: await present(handlers.openChat)(request),
    })),
    "/screen": route(screenRequestSchema, async ({ steps, behind }) => ({
      text: await present(handlers.screen)(steps, behind),
    })),
    // Hanging up, e.g. Ctrl+C in setup, stops the agent's answer.
    "/typed": route(typedRequestSchema, async ({ text }, { hungUp }) => ({
      answer: await present(handlers.typed)(text, hungUp),
    })),
    // Hanging up, e.g. Ctrl+C in the terminal, stops the lesson; it keeps nothing.
    "/learn": async ({ body, hungUp, response }) => {
      const learn = present(handlers.learn);
      const request = parse(learnRequestSchema, body);
      // One JSON line per update, so the terminal can follow the lesson.
      const write = jsonLines(response);
      try {
        write({ result: await learn(request, (update) => write({ update }), hungUp) });
      } catch (error) {
        write({ error: errorMessage(error) });
      }
      response.end();
      return answered;
    },
    "/reset": async () => {
      await handlers.reset();
      return done;
    },
    // Answered before Varys stops, since stopping closes this server and the answer with it.
    "/stop": async ({ response }) => {
      const stop = present(handlers.stop);
      response.once("finish", () => stop());
      sendJson(response, 200, done);
      return answered;
    },
    "/let-go": async () => ({ released: (await handlers.letGo?.()) ?? true }),
    "/notify": route(notifyRequestSchema, async ({ source, message }) => {
      await handlers.notify(source, message);
      return done;
    }),
    "/when": route(whenRequestSchema, async (request, { hungUp }) => ({
      watch: await theirs(() => handlers.when(request, hungUp)),
    })),
    // A caller that hangs up, e.g. its run ended, stops the watch.
    "/observe": route(observeRequestSchema, ({ place, screen, seconds, frames }, { hungUp }) => {
      const observe = present(handlers.observe);
      return theirs(() => observe({ seconds, frames, place, screen }, hungUp));
    }),
    "/now": route(nowRequestSchema, async (request) => {
      const now = handlers.now;
      if (now === undefined) return { text: "Varys can't tell what is happening yet." };
      return { text: await theirs(() => now(request)) };
    }),
    "/when/cancel": route(cancelWhenRequestSchema, async ({ event }) => ({
      stopped: await present(handlers.cancelWhen)(event),
    })),
    "/watches": async () => ({ watches: await handlers.watches() }),
    "/emit": route(emitRequestSchema, async ({ name, data, source, deviceId }) => {
      const problem = customEventNameProblem(name);
      if (problem !== undefined) throw new HttpError(400, problem);
      await handlers.emit({
        name,
        data,
        source,
        deviceId,
      });
      return done;
    }),
  };
}

/**
 * Starts the control endpoint on a random loopback port and writes `control.json`. Requests
 * need the token, a loopback peer and a loopback Host header (against DNS rebinding).
 */
export async function startControlServer(
  handlers: ControlHandlers,
  paths: Pick<VarysPaths, "home">,
): Promise<ControlServer> {
  const token = randomBytes(32).toString("hex");
  const expected = digest(`Bearer ${token}`);
  let port = 0;
  const views = new Set<ServerResponse>();
  const endpoints = new Map(Object.entries(routes(handlers, views)));

  /** Who may ask: a loopback peer naming the loopback host, with the token. */
  const admit = (request: IncomingMessage) => {
    if (!loopback.has(request.socket.remoteAddress ?? "")) {
      throw new HttpError(403, "forbidden");
    }
    const host = request.headers.host ?? "";
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
      throw new HttpError(403, "forbidden");
    }
    if (!timingSafeEqual(digest(request.headers.authorization ?? ""), expected)) {
      throw new HttpError(401, "missing or wrong token");
    }
    if (request.method !== "POST") {
      throw new HttpError(405, "use POST");
    }
  };

  const serve = async (request: IncomingMessage, response: ServerResponse) => {
    try {
      admit(request);
      const body = await readJson(request);
      const endpoint = endpoints.get(request.url ?? "");
      if (endpoint === undefined) throw new HttpError(404, "unknown endpoint");
      const hangUp = new AbortController();
      response.on("close", () => {
        if (!response.writableEnded) hangUp.abort();
      });
      const result = await endpoint({ body, hungUp: hangUp.signal, response });
      if (result !== answered) sendJson(response, 200, result);
    } catch (error) {
      // A stream that already started can only be cut off.
      if (response.headersSent) {
        response.destroy();
        return;
      }
      sendJson(response, error instanceof HttpError ? error.status : 500, {
        error: errorMessage(error),
      });
    }
  };

  const server = createServer((request, response) => void serve(request, response));

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  port = (server.address() as AddressInfo).port;

  const file = controlFilePath(paths);
  try {
    await writePrivateFile(file, JSON.stringify({ port, token }));
  } catch (error) {
    // Nobody could find this server, and it would keep Varys from exiting.
    server.close();
    throw error;
  }

  return {
    port,
    async close() {
      // Open views would otherwise hold the server open.
      for (const view of views) view.end();
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      // Varys is stopping, so nothing still connected gets an answer. Without this, a connection
      // a client opened for its next request holds the stop until the client times it out.
      server.closeAllConnections();
      await closed;
      await rm(file, { force: true });
    },
  };
}

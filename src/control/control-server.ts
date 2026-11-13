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
import type { LessonResult, LessonUpdate } from "../senses/lessons.js";
import type { Choice, PlaceState, Role } from "../server/places.js";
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
  learnRequestSchema,
  lookRequestSchema,
  notifyRequestSchema,
  nowRequestSchema,
  type ObserveResponse,
  observeRequestSchema,
  openChatRequestSchema,
  type PairResponse,
  type PhotoResponse,
  renameRequestSchema,
  type SensorsResponse,
  sayRequestSchema,
  statusRequestSchema,
  tellRequestSchema,
  useRequestSchema,
  type ViewState,
  type WatchState,
  type WhenRequest,
  whenRequestSchema,
} from "./control-protocol.js";

export interface ControlHandlers {
  say(text: string, deviceId?: string, agent?: AgentInfo, urgency?: Urgency): Promise<void>;
  /** Resolves with JPEG bytes. */
  look(deviceId?: string): Promise<Uint8Array>;
  /** Takes one full-quality photo and saves it as a file; rejects when there's no camera. */
  photo?(deviceId?: string): Promise<PhotoResponse>;
  /** Speaks the question and resolves with the transcript of the spoken answer. */
  ask(
    question: string,
    options: {
      deviceId?: string;
      from?: string;
      exact?: boolean;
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
  tell(text: string, to?: string): Promise<string>;
  /** Resolves with the session's current name. */
  checkIn(checkIn: CheckIn): Promise<string>;
  checkOut(id: string | undefined, origin: HookOrigin): Promise<void>;
  status(update: StatusUpdate): Promise<void>;
  /** Open sessions; with `withinMs`, every session active that recently, ended ones too. */
  agents(withinMs?: number): Promise<AgentStatus[]>;
  /** Resolves with the old name, or undefined when no agent fits. */
  rename(agent: string, name: string): Promise<string | undefined>;
  notify(source: string, message: string): Promise<void>;
  /** Publishes a custom event; rejects a name Varys can't use. */
  emit(request: { name: string; data?: string; source?: string; deviceId?: string }): Promise<void>;
  /** Waits once for an event; rejects one Varys can't wait for. */
  when(request: WhenRequest): Promise<WatchState>;
  /** What Varys is waiting for. */
  watches(): Promise<WatchState[]>;
  /** Stops waiting for an event; resolves with what it stopped, empty when it waited for none. */
  cancelWhen?(event: string): Promise<WatchState[]>;
  /** The live picture of the moment, in one place or every place; throws for an unknown place. */
  now?(place?: string): Promise<string>;
  /**
   * Watches a place for a while and says what happened, with a few key frames; `signal`
   * aborts when the caller hangs up. Throws for an unknown place or nothing to watch with.
   */
  observe?(
    request: { place?: string; seconds: number; frames: number },
    signal: AbortSignal,
  ): Promise<ObserveResponse>;
  /** Picks the device for a role, or automatic without one. */
  use(role: Role, device?: string, place?: string): Promise<Choice>;
  /** Each place with the device picked and used for each role. */
  places(): Promise<PlaceState[]>;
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
  /**
   * Learns the user's voice or face now, calling `onUpdate` as it goes; `signal` stops it.
   * Rejects when Varys can't learn it now, e.g. no camera is on.
   */
  learn?(
    request: LearnRequest,
    onUpdate: (update: LessonUpdate) => void,
    signal: AbortSignal,
  ): Promise<LessonResult>;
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
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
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

  const server = createServer(async (request, response) => {
    try {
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
      const body = await readJson(request);
      switch (request.url) {
        case "/say": {
          const { text, deviceId, agent, urgency } = parse(sayRequestSchema, body);
          await handlers.say(text, deviceId, agent, urgency);
          sendJson(response, 200, {});
          return;
        }
        case "/look": {
          const { deviceId } = parse(lookRequestSchema, body);
          const jpeg = await handlers.look(deviceId);
          response.writeHead(200, { "content-type": "image/jpeg", "cache-control": "no-store" });
          response.end(jpeg);
          return;
        }
        case "/photo": {
          const { deviceId } = parse(lookRequestSchema, body);
          if (handlers.photo === undefined)
            throw new HttpError(404, "Varys can't take photos here");
          sendJson(response, 200, await handlers.photo(deviceId));
          return;
        }
        case "/ask": {
          const { question, deviceId, from, exact, timeoutMs, agent } = parse(
            askRequestSchema,
            body,
          );
          // A run that ends mid-question hangs up; stop listening for it then.
          const asker = new AbortController();
          response.on("close", () => {
            if (!response.writableEnded) asker.abort();
          });
          const answer = await handlers.ask(question, {
            timeoutMs,
            signal: asker.signal,
            ...(deviceId === undefined ? {} : { deviceId }),
            ...(from === undefined ? {} : { from }),
            ...(exact === true ? { exact } : {}),
            ...(agent === undefined ? {} : { agent }),
          });
          sendJson(response, 200, { answer });
          return;
        }
        case "/approve": {
          const approval = parse(approveRequestSchema, body);
          // The hook stops waiting when the user answers on screen; stop asking then.
          const asker = new AbortController();
          response.on("close", () => {
            if (!response.writableEnded) asker.abort();
          });
          sendJson(response, 200, await handlers.approve(approval, asker.signal));
          return;
        }
        case "/allowed": {
          sendJson(response, 200, {
            allowed: await handlers.allowed(parse(allowedRequestSchema, body)),
          });
          return;
        }
        case "/tell": {
          const { text, to } = parse(tellRequestSchema, body);
          sendJson(response, 200, { result: await handlers.tell(text, to) });
          return;
        }
        case "/checkin": {
          const name = await handlers.checkIn(parse(checkInRequestSchema, body));
          sendJson(response, 200, { name });
          return;
        }
        case "/checkout": {
          const { id, ...origin } = parse(checkOutRequestSchema, body);
          await handlers.checkOut(id, origin);
          sendJson(response, 200, {});
          return;
        }
        case "/status": {
          await handlers.status(parse(statusRequestSchema, body));
          sendJson(response, 200, {});
          return;
        }
        case "/agents": {
          const { withinMs } = parse(agentsRequestSchema, body);
          sendJson(response, 200, { agents: await handlers.agents(withinMs) });
          return;
        }
        case "/rename": {
          const { agent, name } = parse(renameRequestSchema, body);
          const renamed = await handlers.rename(agent, name);
          sendJson(response, 200, renamed === undefined ? {} : { renamed });
          return;
        }
        case "/sensors": {
          sendJson(response, 200, { devices: (await handlers.sensors?.()) ?? [] });
          return;
        }
        case "/use": {
          const { role, device, place } = parse(useRequestSchema, body);
          try {
            sendJson(response, 200, await handlers.use(role, device, place));
          } catch (error) {
            // An unknown or unclear device is the caller's to fix, not a crash.
            throw new HttpError(400, error instanceof Error ? error.message : String(error));
          }
          return;
        }
        case "/view": {
          const view = handlers.view;
          if (view === undefined) throw new HttpError(404, "unknown endpoint");
          // One JSON line per change, until the viewer hangs up.
          response.writeHead(200, {
            "content-type": "application/x-ndjson",
            "cache-control": "no-store",
          });
          let sent = "";
          const send = () => {
            const line = JSON.stringify(view());
            if (line === sent) return;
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
          return;
        }
        case "/pair": {
          if (handlers.pair === undefined) throw new HttpError(404, "unknown endpoint");
          sendJson(response, 200, handlers.pair());
          return;
        }
        case "/handoff": {
          if (handlers.handOff === undefined) throw new HttpError(404, "unknown endpoint");
          const { project, request, sameChat, name } = parse(handOffRequestSchema, body);
          sendJson(response, 200, {
            text: await handlers.handOff(project, request, sameChat === true, name),
          });
          return;
        }
        case "/open-chat": {
          if (handlers.openChat === undefined) throw new HttpError(404, "unknown endpoint");
          const { request } = parse(openChatRequestSchema, body);
          sendJson(response, 200, { text: await handlers.openChat(request) });
          return;
        }
        case "/learn": {
          const learn = handlers.learn;
          if (learn === undefined) throw new HttpError(404, "unknown endpoint");
          const request = parse(learnRequestSchema, body);
          // Hanging up, e.g. Ctrl+C in the terminal, stops the lesson; it keeps nothing.
          const stop = new AbortController();
          response.on("close", () => {
            if (!response.writableEnded) stop.abort();
          });
          // One JSON line per update, so the terminal can follow the lesson.
          response.writeHead(200, {
            "content-type": "application/x-ndjson",
            "cache-control": "no-store",
          });
          const line = (value: unknown) => response.write(`${JSON.stringify(value)}\n`);
          try {
            line({ result: await learn(request, (update) => line({ update }), stop.signal) });
          } catch (error) {
            line({ error: error instanceof Error ? error.message : String(error) });
          }
          response.end();
          return;
        }
        case "/places": {
          sendJson(response, 200, { places: await handlers.places() });
          return;
        }
        case "/reset": {
          await handlers.reset();
          sendJson(response, 200, {});
          return;
        }
        case "/let-go": {
          sendJson(response, 200, { released: (await handlers.letGo?.()) ?? true });
          return;
        }
        case "/notify": {
          const { source, message } = parse(notifyRequestSchema, body);
          await handlers.notify(source, message);
          sendJson(response, 200, {});
          return;
        }
        case "/when": {
          const request = parse(whenRequestSchema, body);
          try {
            sendJson(response, 200, { watch: await handlers.when(request) });
          } catch (error) {
            throw new HttpError(400, error instanceof Error ? error.message : String(error));
          }
          return;
        }
        case "/observe": {
          if (handlers.observe === undefined) throw new HttpError(404, "unknown endpoint");
          const { place, seconds, frames } = parse(observeRequestSchema, body);
          // A caller that hangs up, e.g. its run ended, stops the watch.
          const watcher = new AbortController();
          response.on("close", () => {
            if (!response.writableEnded) watcher.abort();
          });
          let result: ObserveResponse;
          try {
            result = await handlers.observe(
              { seconds, frames, ...(place === undefined ? {} : { place }) },
              watcher.signal,
            );
          } catch (error) {
            throw new HttpError(400, error instanceof Error ? error.message : String(error));
          }
          sendJson(response, 200, result);
          return;
        }
        case "/now": {
          const { place } = parse(nowRequestSchema, body);
          if (handlers.now === undefined) {
            sendJson(response, 200, { text: "Varys can't tell what is happening yet." });
            return;
          }
          try {
            sendJson(response, 200, { text: await handlers.now(place) });
          } catch (error) {
            throw new HttpError(400, error instanceof Error ? error.message : String(error));
          }
          return;
        }
        case "/when/cancel": {
          if (handlers.cancelWhen === undefined) throw new HttpError(404, "unknown endpoint");
          const { event } = parse(cancelWhenRequestSchema, body);
          sendJson(response, 200, { stopped: await handlers.cancelWhen(event) });
          return;
        }
        case "/watches": {
          sendJson(response, 200, { watches: await handlers.watches() });
          return;
        }
        case "/emit": {
          const { name, data, source, deviceId } = parse(emitRequestSchema, body);
          const problem = customEventNameProblem(name);
          if (problem !== undefined) {
            throw new HttpError(400, problem);
          }
          await handlers.emit({
            name,
            ...(data === undefined ? {} : { data }),
            ...(source === undefined ? {} : { source }),
            ...(deviceId === undefined ? {} : { deviceId }),
          });
          sendJson(response, 200, {});
          return;
        }
        default:
          throw new HttpError(404, "unknown endpoint");
      }
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof Error ? error.message : String(error);
      sendJson(response, status, { error: message });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  port = (server.address() as AddressInfo).port;

  const file = controlFilePath(paths);
  await writePrivateFile(file, JSON.stringify({ port, token }));

  return {
    port,
    async close() {
      // Open views would otherwise hold the server open.
      for (const view of views) view.end();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(file, { force: true });
    },
  };
}

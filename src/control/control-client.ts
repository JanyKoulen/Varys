import { readFile } from "node:fs/promises";
import { approveAnswerMs } from "../chats/approve.js";
import type { VarysPaths } from "../core/paths.js";
import type { LessonResult, LessonUpdate } from "../senses/lessons.js";
import {
  type AgentsRequest,
  type AgentsResponse,
  type AllowedRequest,
  type ApproveRequest,
  type ApproveResponse,
  type AskRequest,
  agentsResponseSchema,
  allowedResponseSchema,
  approveResponseSchema,
  askResponseSchema,
  type CheckInRequest,
  type CheckOutRequest,
  type ControlInfo,
  cancelWhenResponseSchema,
  checkInResponseSchema,
  controlFilePath,
  controlInfoSchema,
  type EmitRequest,
  errorResponseSchema,
  type HandOffRequest,
  handOffResponseSchema,
  type LearnRequest,
  type LookRequest,
  learnLineSchema,
  type NotifyRequest,
  type NowRequest,
  nowResponseSchema,
  type ObserveRequest,
  type ObserveResponse,
  type OpenChatRequest,
  observeResponseSchema,
  openChatResponseSchema,
  type PairResponse,
  type PhotoResponse,
  type PlacesResponse,
  pairResponseSchema,
  photoResponseSchema,
  placesResponseSchema,
  renameResponseSchema,
  type SayRequest,
  type SensorsResponse,
  type StatusRequest,
  sensorsResponseSchema,
  type TellRequest,
  tellResponseSchema,
  type UseRequest,
  type UseResponse,
  useResponseSchema,
  type ViewState,
  viewStateSchema,
  type WatchState,
  type WhenRequest,
  watchesResponseSchema,
  whenResponseSchema,
} from "./control-protocol.js";

/** Time allowed for Varys to wait for a reply in progress and say the question. */
const askSpeakingMs = 120_000;
/** A lesson waits for a download, says what to do, then listens or looks for under a minute. */
const lessonMs = 5 * 60_000;
export class ControlError extends Error {}
/** Varys isn't running, as opposed to running and refusing the request. */
export class NotRunningError extends ControlError {
  constructor() {
    super("Varys isn't running.");
  }
}

export interface ControlClient {
  say(request: SayRequest): Promise<void>;
  look(request: LookRequest): Promise<Uint8Array>;
  /** One full-quality photo, saved as a file by Varys. */
  photo(request: LookRequest): Promise<PhotoResponse>;
  /** Asks the user a question out loud and returns the answer; `signal` stops asking. */
  ask(request: AskRequest, signal?: AbortSignal): Promise<string>;
  /** Asks the user out loud whether a session may use a tool; `signal` stops asking. */
  approve(request: ApproveRequest, signal?: AbortSignal): Promise<ApproveResponse>;
  /** Whether a tool call is the retry of a stopped step the user allowed out loud; uses it up. */
  allowed(request: AllowedRequest): Promise<boolean>;
  notify(request: NotifyRequest, timeoutMs?: number): Promise<void>;
  /** Publishes a custom event for routines with a matching `on:`. */
  emit(request: EmitRequest): Promise<void>;
  /** Waits once for an event, then says a line and tells the session that asked. */
  when(request: WhenRequest): Promise<WatchState>;
  watches(): Promise<WatchState[]>;
  /** Stops waiting for an event; resolves with what it stopped. */
  cancelWhen(event: string): Promise<WatchState[]>;
  /**
   * The live picture of the moment, in a few lines: who is in view, what the microphone
   * hears, the last minute and the conversation.
   */
  now(request?: NowRequest): Promise<string>;
  /**
   * Watches a place for `seconds`, then resolves with what happened and a few key frames.
   * `signal` stops watching.
   */
  observe(request: ObserveRequest, signal?: AbortSignal): Promise<ObserveResponse>;
  reset(): Promise<void>;
  /**
   * Has Varys close the process holding today's chat, so another app can open it. False while
   * it is answering there.
   */
  letGo(): Promise<boolean>;
  /** Passes the user's words to a running session; resolves with what happened, in a sentence. */
  tell(request: TellRequest): Promise<string>;
  /** Lists this session or keeps it listed; resolves with its current name. */
  checkIn(request: CheckInRequest): Promise<string>;
  checkOut(request: CheckOutRequest, timeoutMs?: number): Promise<void>;
  /** A hook's report of what its session is doing. */
  status(request: StatusRequest, timeoutMs?: number): Promise<void>;
  agents(request?: AgentsRequest): Promise<AgentsResponse["agents"]>;
  /** Resolves with the old name, or undefined when no agent fits. */
  rename(agent: string, name: string): Promise<string | undefined>;
  /** Picks the device for a role; without a device, Varys picks one that is on. */
  use(request: UseRequest): Promise<UseResponse>;
  places(): Promise<PlacesResponse["places"]>;
  /** Each device with whether it is connected and its camera and microphone are on. */
  sensors(): Promise<SensorsResponse["devices"]>;
  /** One-time links a phone opens to pair, as the console's QR code has. */
  pair(): Promise<PairResponse>;
  /** Runs a request in a project's folder; resolves with what to tell the user meanwhile. */
  handOff(request: HandOffRequest): Promise<string>;
  /** Opens a new chat the user drives, with the request typed in; resolves with what to tell them. */
  openChat(request: OpenChatRequest): Promise<string>;
  /**
   * Learns the user's voice or face now, calling `onUpdate` as it goes; `signal` stops it.
   * Rejects when Varys can't learn it now.
   */
  learn(
    request: LearnRequest,
    onUpdate?: (update: LessonUpdate) => void,
    signal?: AbortSignal,
  ): Promise<LessonResult>;
  /**
   * Calls `onState` with what the terminal view shows, again on each change. Resolves when
   * Varys stops or `signal` aborts.
   */
  watch(onState: (state: ViewState) => void, signal: AbortSignal): Promise<void>;
}

async function readControlInfo(paths: Pick<VarysPaths, "home">): Promise<ControlInfo> {
  let text: string;
  try {
    text = await readFile(controlFilePath(paths), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new NotRunningError();
    }
    throw error;
  }
  const parsed = controlInfoSchema.safeParse(JSON.parse(text));
  if (!parsed.success) {
    throw new ControlError("Varys's control file is invalid; restart Varys.");
  }
  return parsed.data;
}

export function createControlClient(paths: Pick<VarysPaths, "home">): ControlClient {
  async function post(
    path: string,
    body: unknown,
    timeoutMs: number | undefined,
    stop?: AbortSignal,
  ): Promise<Response> {
    const info = await readControlInfo(paths);
    const signals = [
      ...(timeoutMs === undefined ? [] : [AbortSignal.timeout(timeoutMs)]),
      ...(stop === undefined ? [] : [stop]),
    ];
    let response: Response;
    try {
      response = await fetch(`http://127.0.0.1:${info.port}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${info.token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        ...(signals.length === 0 ? {} : { signal: AbortSignal.any(signals) }),
      });
    } catch (error) {
      if (error instanceof Error && error.name === "TimeoutError") {
        throw new ControlError("Varys didn't answer in time.");
      }
      throw new NotRunningError();
    }
    if (!response.ok) {
      const parsed = errorResponseSchema.safeParse(await response.json().catch(() => ({})));
      throw new ControlError(
        parsed.success ? parsed.data.error : `Varys returned ${response.status}`,
      );
    }
    return response;
  }

  return {
    async say(request) {
      await post("/say", request, 30_000);
    },
    async look(request) {
      const response = await post("/look", request, 15_000);
      return new Uint8Array(await response.arrayBuffer());
    },
    async photo(request) {
      // The device gets a while to take the photo and send it, then the live frame is used.
      const response = await post("/photo", request, 30_000);
      const parsed = photoResponseSchema.safeParse(await response.json());
      if (!parsed.success) throw new ControlError("Varys sent an invalid answer.");
      return parsed.data;
    },
    async ask(request, signal) {
      // Varys first waits its turn to speak and says the question; the answer window starts after.
      const response = await post(
        "/ask",
        request,
        (request.timeoutMs ?? 60_000) + askSpeakingMs,
        signal,
      );
      const parsed = askResponseSchema.safeParse(await response.json());
      if (!parsed.success) {
        throw new ControlError("Varys sent an invalid answer.");
      }
      return parsed.data.answer;
    },
    async approve(request, signal) {
      // At most two questions, each waiting its turn to be said and then for the answer.
      const response = await post(
        "/approve",
        request,
        2 * (approveAnswerMs + askSpeakingMs),
        signal,
      );
      const parsed = approveResponseSchema.safeParse(await response.json());
      if (!parsed.success) {
        throw new ControlError("Varys sent an invalid answer.");
      }
      return parsed.data;
    },
    async allowed(request) {
      // Every tool call waits for this, so a busy Varys mustn't hold the session up for long.
      const response = await post("/allowed", request, 3000);
      const parsed = allowedResponseSchema.safeParse(await response.json());
      if (!parsed.success) {
        throw new ControlError("Varys sent an invalid answer.");
      }
      return parsed.data.allowed;
    },
    async tell(request) {
      const response = await post("/tell", request, 10_000);
      const parsed = tellResponseSchema.safeParse(await response.json());
      if (!parsed.success) {
        throw new ControlError("Varys sent an invalid answer.");
      }
      return parsed.data.result;
    },
    async checkIn(request) {
      const response = await post("/checkin", request, 5000);
      const parsed = checkInResponseSchema.safeParse(await response.json());
      return parsed.success ? parsed.data.name : request.agent.name;
    },
    async checkOut(request, timeoutMs = 1000) {
      await post("/checkout", request, timeoutMs);
    },
    async status(request, timeoutMs = 1000) {
      await post("/status", request, timeoutMs);
    },
    async agents(request = {}) {
      const response = await post("/agents", request, 5000);
      const parsed = agentsResponseSchema.safeParse(await response.json());
      return parsed.success ? parsed.data.agents : [];
    },
    async rename(agent, name) {
      const response = await post("/rename", { agent, name }, 5000);
      const parsed = renameResponseSchema.safeParse(await response.json());
      return parsed.success ? parsed.data.renamed : undefined;
    },
    async sensors() {
      const response = await post("/sensors", {}, 5000);
      const parsed = sensorsResponseSchema.safeParse(await response.json());
      return parsed.success ? parsed.data.devices : [];
    },
    async use(request) {
      const response = await post("/use", request, 5000);
      const parsed = useResponseSchema.safeParse(await response.json());
      if (!parsed.success) throw new ControlError("Varys sent an invalid answer.");
      return parsed.data;
    },
    async places() {
      const response = await post("/places", {}, 5000);
      const parsed = placesResponseSchema.safeParse(await response.json());
      return parsed.success ? parsed.data.places : [];
    },
    async reset() {
      await post("/reset", {}, 15_000);
    },
    async letGo() {
      const response = await post("/let-go", {}, 15_000);
      const body = (await response.json()) as { released?: unknown };
      return body.released !== false;
    },
    async pair() {
      const response = await post("/pair", {}, 5000);
      const parsed = pairResponseSchema.safeParse(await response.json());
      if (!parsed.success) throw new ControlError("Varys sent an invalid answer.");
      return parsed.data;
    },
    async handOff(request) {
      const response = await post("/handoff", request, 10_000);
      const parsed = handOffResponseSchema.safeParse(await response.json());
      if (!parsed.success) throw new ControlError("Varys sent an invalid answer.");
      return parsed.data.text;
    },
    async openChat(request) {
      const response = await post("/open-chat", request, 15_000);
      const parsed = openChatResponseSchema.safeParse(await response.json());
      if (!parsed.success) throw new ControlError("Varys sent an invalid answer.");
      return parsed.data.text;
    },
    async learn(request, onUpdate = () => {}, signal) {
      let response: Response;
      try {
        response = await post("/learn", request, lessonMs, signal);
      } catch (error) {
        if (error instanceof ControlError && error.message === "unknown endpoint") {
          throw new ControlError("This Varys can't learn on purpose yet; restart it to update.");
        }
        throw error;
      }
      if (response.body === null) throw new ControlError("Varys sent no answer.");
      const decoder = new TextDecoder();
      let buffered = "";
      try {
        for await (const chunk of response.body) {
          buffered += decoder.decode(chunk, { stream: true });
          let end = buffered.indexOf("\n");
          while (end !== -1) {
            const parsed = learnLineSchema.safeParse(JSON.parse(buffered.slice(0, end)));
            buffered = buffered.slice(end + 1);
            end = buffered.indexOf("\n");
            if (!parsed.success) continue;
            const line = parsed.data;
            if ("error" in line) throw new ControlError(line.error);
            if ("result" in line) return line.result;
            onUpdate(line.update);
          }
        }
      } catch (error) {
        if (error instanceof ControlError) throw error;
        if (signal?.aborted) throw new ControlError("Stopped.");
        // Varys stopped mid-lesson, or sent something that isn't JSON.
      }
      throw new ControlError("Varys stopped before the lesson ended.");
    },
    async watch(onState, signal) {
      const response = await post("/view", {}, undefined, signal);
      if (response.body === null) return;
      const decoder = new TextDecoder();
      let buffered = "";
      try {
        for await (const chunk of response.body) {
          buffered += decoder.decode(chunk, { stream: true });
          let end = buffered.indexOf("\n");
          while (end !== -1) {
            const parsed = viewStateSchema.safeParse(JSON.parse(buffered.slice(0, end)));
            buffered = buffered.slice(end + 1);
            if (parsed.success) onState(parsed.data);
            end = buffered.indexOf("\n");
          }
        }
      } catch (error) {
        // Varys stopped, or the view hung up.
        if (signal.aborted || error instanceof TypeError) return;
        throw error;
      }
    },
    async emit(request) {
      await post("/emit", request, 5000);
    },
    async when(request) {
      const response = await post("/when", request, 5000);
      const parsed = whenResponseSchema.safeParse(await response.json());
      if (!parsed.success) throw new ControlError("Varys sent an invalid answer.");
      return parsed.data.watch;
    },
    async cancelWhen(event) {
      const response = await post("/when/cancel", { event }, 5000);
      const parsed = cancelWhenResponseSchema.safeParse(await response.json());
      if (!parsed.success) throw new ControlError("Varys sent an invalid answer.");
      return parsed.data.stopped;
    },
    async watches() {
      const response = await post("/watches", {}, 5000);
      const parsed = watchesResponseSchema.safeParse(await response.json());
      if (!parsed.success) throw new ControlError("Varys sent an invalid answer.");
      return parsed.data.watches;
    },
    async now(request = {}) {
      const response = await post("/now", request, 5000);
      const parsed = nowResponseSchema.safeParse(await response.json());
      if (!parsed.success) throw new ControlError("Varys sent an invalid answer.");
      return parsed.data.text;
    },
    async observe(request, signal) {
      // The watch itself, then a little longer to sum it up.
      const response = await post("/observe", request, request.seconds * 1000 + 30_000, signal);
      const parsed = observeResponseSchema.safeParse(await response.json());
      if (!parsed.success) throw new ControlError("Varys sent an invalid answer.");
      return parsed.data;
    },
    async notify(request, timeoutMs = 1000) {
      await post("/notify", request, timeoutMs);
    },
  };
}

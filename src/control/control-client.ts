import { readFile } from "node:fs/promises";
import type { z } from "zod";
import { approveAnswerMs } from "../chats/approve.js";
import type { VarysPaths } from "../core/paths.js";
import { errorCode, recordOrEmpty } from "../core/unknown.js";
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
  lookNoteHeader,
  type NearbyDevice,
  type NotifyRequest,
  type NowRequest,
  nearbyResponseSchema,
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
  type SayResponse,
  type ScreenRequest,
  type SensorsResponse,
  type ShareRequest,
  type ShareResponse,
  type StatusRequest,
  type Still,
  sayResponseSchema,
  screenResponseSchema,
  sensorsResponseSchema,
  shareResponseSchema,
  statusResponseSchema,
  type TellRequest,
  type TypedRequest,
  tellResponseSchema,
  typedResponseSchema,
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

// How the command line and the MCP server reach a running Varys: reads `control.json` for its port
// and token, sends one request, checks the answer against control-protocol.ts, and says plainly
// when Varys isn't running.

/** Time allowed for Varys to wait for a reply in progress and say the question. */
const askSpeakingMs = 120_000;
/** Today's chat answering typed words: as long as a spoken request may take, and a question. */
const typedAnswerMs = 10 * 60_000;
/** A lesson waits for a download, says what to do, then listens or looks for under a minute. */
const lessonMs = 5 * 60_000;
// Each budget below covers the longest Varys's own work can take, with room to spare: a call
// that gives up first tells the agent it failed while the work still happens, and the agent
// does it again.
/** A line waits up to 20 s for its moment to be judged, then for its turn on the speaker. */
const sayWaitMs = 60_000;
/** Then it is said: about 15 characters a second, so this leaves room. */
const sayPerCharacterMs = 100;
/** Words for a Codex chat wait up to 15 s for `codex queue`. */
const tellMs = 30_000;
/** `claude --bg` gets 30 s, once more on a refusal, and passing words on 15 s. */
const handOffMs = 90_000;
export class ControlError extends Error {
  /** The HTTP status Varys turned the request away with, if it did. */
  readonly status: number | undefined;

  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}
/** Varys isn't running, as opposed to running and refusing the request. */
export class NotRunningError extends ControlError {
  constructor() {
    super("Varys isn't running. Start it with `varys start`, then try again.");
  }
}

// What went wrong, then the one thing to do about it, naming a real command: as the Rust
// compiler ends an error with a "help:" line and gh says "run gh auth login".

/** Restarting the running Varys brings it to the version this command is. */
const restart = "Restart it: `varys stop`, then `varys start`.";

/** Varys didn't answer before the request's time ran out. */
const noAnswerInTime =
  "Varys didn't answer in time. If that keeps happening, restart it: Ctrl+C where it runs (or `varys stop`), then `varys start`.";

export interface ControlClient {
  /** Resolves once said, or with why an agent's line waits for later. */
  say(request: SayRequest): Promise<SayResponse>;
  look(request: LookRequest): Promise<Still>;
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
  /** Asks Varys to stop, as Ctrl+C where it runs does; resolves once it has begun to. */
  stop(): Promise<void>;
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
  /**
   * A hook's report of what its session is doing. At the end of a turn, resolves with a note
   * that hands the turn back, when Varys has one.
   */
  status(request: StatusRequest, timeoutMs?: number): Promise<string | undefined>;
  agents(request?: AgentsRequest): Promise<AgentsResponse["agents"]>;
  /** Resolves with the old name, or undefined when no agent fits. */
  rename(agent: string, name: string): Promise<string | undefined>;
  /** Picks the device for a role; without a device, Varys picks one that is on. */
  use(request: UseRequest): Promise<UseResponse>;
  /** Says a speaker is one others use too, or the user's own. */
  share(request: ShareRequest): Promise<ShareResponse>;
  places(): Promise<PlacesResponse["places"]>;
  /** Devices found on the network that the user hasn't added yet, such as cameras. */
  nearby(): Promise<NearbyDevice[]>;
  /** Each device with whether it is connected and its camera and microphone are on. */
  sensors(): Promise<SensorsResponse["devices"]>;
  /** One-time links a phone opens to pair, as the console's QR code has. */
  pair(): Promise<PairResponse>;
  /** Runs a request in a project's folder; resolves with what to tell the user meanwhile. */
  handOff(request: HandOffRequest): Promise<string>;
  /** Opens a new chat the user drives, with the request typed in; resolves with what to tell them. */
  openChat(request: OpenChatRequest): Promise<string>;
  /** Moves on this computer's screen, in order; resolves with what happened. */
  screen(request: ScreenRequest): Promise<string>;
  /**
   * Gives today's chat with Varys words the user typed, as if said out loud; resolves with its
   * answer. `signal` stops it.
   */
  typed(request: TypedRequest, signal?: AbortSignal): Promise<string>;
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
    if (errorCode(error) === "ENOENT") {
      throw new NotRunningError();
    }
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // Left cut short, e.g. by a full disk: the same as one with the wrong fields.
  }
  const parsed = controlInfoSchema.safeParse(json);
  if (!parsed.success) {
    throw new ControlError(
      `Varys's control file (${controlFilePath(paths)}) is damaged. Start Varys again with \`varys start\`: it writes a new one.`,
    );
  }
  return parsed.data;
}

/** The JSON of a response as `schema` describes it; anything else is an invalid answer. */
async function answer<T extends z.ZodType>(
  response: Promise<Response>,
  schema: T,
): Promise<z.output<T>> {
  const parsed = schema.safeParse(await (await response).json().catch(() => undefined));
  if (!parsed.success)
    throw new ControlError(
      `Varys sent an answer this command can't read, as happens when the running Varys is another version. ${restart}`,
    );
  return parsed.data;
}

/** The JSON of a response as `schema` describes it, or undefined, for answers with a default. */
async function answerOrNothing<T extends z.ZodType>(
  response: Promise<Response>,
  schema: T,
): Promise<z.output<T> | undefined> {
  const parsed = schema.safeParse(await (await response).json().catch(() => undefined));
  return parsed.success ? parsed.data : undefined;
}

/** Each line of a streamed response, parsed as JSON, as it arrives. */
async function* jsonLines(body: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
  const decoder = new TextDecoder();
  let buffered = "";
  for await (const chunk of body) {
    buffered += decoder.decode(chunk, { stream: true });
    let end = buffered.indexOf("\n");
    while (end !== -1) {
      const line = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      yield JSON.parse(line);
      end = buffered.indexOf("\n");
    }
  }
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
        throw new ControlError(noAnswerInTime);
      }
      throw new NotRunningError();
    }
    if (!response.ok) {
      const parsed = errorResponseSchema.safeParse(await response.json().catch(() => ({})));
      const said = parsed.success ? parsed.data.error : undefined;
      throw new ControlError(
        said === "unknown endpoint"
          ? `The running Varys is older than this command. ${restart}`
          : (said ??
              `Varys's control port answered HTTP ${response.status} without a reason, as another program would. If Varys stopped without cleaning up, \`varys start\` starts it again.`),
        response.status,
      );
    }
    return response;
  }

  return {
    async say(request) {
      // Varys answers once the line has been said, so a long one takes a while. An answer with
      // nothing to read means the line was said.
      const timeoutMs = sayWaitMs + request.text.length * sayPerCharacterMs;
      return (await answerOrNothing(post("/say", request, timeoutMs), sayResponseSchema)) ?? {};
    },
    async look(request) {
      // A sharp still gets as long as a photo: the device takes it and sends it.
      const response = await post("/look", request, request.sharp === true ? 30_000 : 15_000);
      const note = response.headers.get(lookNoteHeader);
      return {
        jpeg: new Uint8Array(await response.arrayBuffer()),
        note: note === null ? undefined : decodeURIComponent(note),
      };
    },
    async photo(request) {
      // The device gets a while to take the photo and send it, then the live frame is used.
      return answer(post("/photo", request, 30_000), photoResponseSchema);
    },
    async ask(request, signal) {
      // Varys first waits its turn to speak and says the question; the answer window starts after.
      const timeoutMs = (request.timeoutMs ?? 60_000) + askSpeakingMs;
      const reply = await answer(post("/ask", request, timeoutMs, signal), askResponseSchema);
      return reply.answer;
    },
    async approve(request, signal) {
      // At most two questions, each waiting its turn to be said and then for the answer.
      return answer(
        post("/approve", request, 2 * (approveAnswerMs + askSpeakingMs), signal),
        approveResponseSchema,
      );
    },
    async allowed(request) {
      // Every tool call waits for this, so a busy Varys mustn't hold the session up for long.
      const { allowed } = await answer(post("/allowed", request, 3000), allowedResponseSchema);
      return allowed;
    },
    async tell(request) {
      const { result } = await answer(post("/tell", request, tellMs), tellResponseSchema);
      return result;
    },
    async checkIn(request) {
      const reply = await answerOrNothing(post("/checkin", request, 5000), checkInResponseSchema);
      return reply?.name ?? request.agent.name;
    },
    async checkOut(request, timeoutMs = 1000) {
      await post("/checkout", request, timeoutMs);
    },
    async status(request, timeoutMs = 1000) {
      const reply = await answerOrNothing(
        post("/status", request, timeoutMs),
        statusResponseSchema,
      );
      return reply?.handBack;
    },
    async agents(request = {}) {
      const reply = await answerOrNothing(post("/agents", request, 5000), agentsResponseSchema);
      return reply?.agents ?? [];
    },
    async rename(agent, name) {
      const reply = await answerOrNothing(
        post("/rename", { agent, name }, 5000),
        renameResponseSchema,
      );
      return reply?.renamed;
    },
    async sensors() {
      const reply = await answerOrNothing(post("/sensors", {}, 5000), sensorsResponseSchema);
      return reply?.devices ?? [];
    },
    async use(request) {
      return answer(post("/use", request, 5000), useResponseSchema);
    },
    async share(request) {
      return answer(post("/share", request, 5000), shareResponseSchema);
    },
    async places() {
      const reply = await answerOrNothing(post("/places", {}, 5000), placesResponseSchema);
      return reply?.places ?? [];
    },
    async nearby() {
      const reply = await answerOrNothing(post("/nearby", {}, 5000), nearbyResponseSchema);
      return reply?.devices ?? [];
    },
    async reset() {
      await post("/reset", {}, 15_000);
    },
    async stop() {
      await post("/stop", {}, 5000);
    },
    async letGo() {
      const response = await post("/let-go", {}, 15_000);
      return recordOrEmpty(await response.json().catch(() => ({}))).released !== false;
    },
    async pair() {
      return answer(post("/pair", {}, 5000), pairResponseSchema);
    },
    async handOff(request) {
      const { text } = await answer(post("/handoff", request, handOffMs), handOffResponseSchema);
      return text;
    },
    async openChat(request) {
      const { text } = await answer(post("/open-chat", request, 15_000), openChatResponseSchema);
      return text;
    },
    async screen(request) {
      // The first move on a Mac may wait for its helper to be built.
      const { text } = await answer(post("/screen", request, 120_000), screenResponseSchema);
      return text;
    },
    async typed(request, signal) {
      // The agent may work a while, and ask the user out loud before a step.
      const reply = await answer(
        post("/typed", request, typedAnswerMs, signal),
        typedResponseSchema,
      );
      return reply.answer;
    },
    async learn(request, onUpdate = () => {}, signal) {
      const response = await post("/learn", request, lessonMs, signal);
      if (response.body === null) throw new ControlError("Varys sent no answer.");
      try {
        for await (const value of jsonLines(response.body)) {
          const parsed = learnLineSchema.safeParse(value);
          if (!parsed.success) continue;
          const line = parsed.data;
          if ("error" in line) throw new ControlError(line.error);
          if ("result" in line) return line.result;
          onUpdate(line.update);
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
      try {
        for await (const value of jsonLines(response.body)) {
          const parsed = viewStateSchema.safeParse(value);
          if (parsed.success) onState(parsed.data);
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
      // Asking the user first takes as long as a permission question.
      const timeoutMs = request.sendOk === true ? 2 * (approveAnswerMs + askSpeakingMs) : 5000;
      const { watch } = await answer(post("/when", request, timeoutMs), whenResponseSchema);
      return watch;
    },
    async cancelWhen(event) {
      const { stopped } = await answer(
        post("/when/cancel", { event }, 5000),
        cancelWhenResponseSchema,
      );
      return stopped;
    },
    async watches() {
      const { watches } = await answer(post("/watches", {}, 5000), watchesResponseSchema);
      return watches;
    },
    async now(request = {}) {
      const { text } = await answer(post("/now", request, 5000), nowResponseSchema);
      return text;
    },
    async observe(request, signal) {
      // The watch itself, then a little longer to sum it up.
      return answer(
        post("/observe", request, request.seconds * 1000 + 30_000, signal),
        observeResponseSchema,
      );
    },
    async notify(request, timeoutMs = 1000) {
      await post("/notify", request, timeoutMs);
    },
  };
}

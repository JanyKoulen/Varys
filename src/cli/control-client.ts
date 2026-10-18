import { readFile } from "node:fs/promises";
import type { VarysPaths } from "../core/paths.js";
import {
  type AskRequest,
  askResponseSchema,
  type ControlInfo,
  controlFilePath,
  controlInfoSchema,
  errorResponseSchema,
  type InboxRequest,
  inboxResponseSchema,
  type LookRequest,
  type NotifyRequest,
  type SayRequest,
  type TellRequest,
  tellResponseSchema,
} from "./control-protocol.js";

/** Time allowed for Varys to wait for a reply in progress and say the question. */
const askSpeakingMs = 120_000;
export class ControlError extends Error {}

export interface ControlClient {
  say(request: SayRequest): Promise<void>;
  look(request: LookRequest): Promise<Uint8Array>;
  ask(request: AskRequest): Promise<string>;
  notify(request: NotifyRequest, timeoutMs?: number): Promise<void>;
  reset(): Promise<void>;
  inbox(request: InboxRequest, signal?: AbortSignal): Promise<string[]>;
  /** Resolves with the name of the agent that got the message, or undefined if none. */
  tell(request: TellRequest): Promise<string | undefined>;
}

async function readControlInfo(paths: Pick<VarysPaths, "home">): Promise<ControlInfo> {
  let text: string;
  try {
    text = await readFile(controlFilePath(paths), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ControlError("Varys isn't running.");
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
    timeoutMs: number,
    stop?: AbortSignal,
  ): Promise<Response> {
    const info = await readControlInfo(paths);
    let response: Response;
    try {
      response = await fetch(`http://127.0.0.1:${info.port}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${info.token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal:
          stop === undefined
            ? AbortSignal.timeout(timeoutMs)
            : AbortSignal.any([AbortSignal.timeout(timeoutMs), stop]),
      });
    } catch (error) {
      if (error instanceof Error && error.name === "TimeoutError") {
        throw new ControlError("Varys didn't answer in time.");
      }
      throw new ControlError("Varys isn't running.");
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
    async ask(request) {
      // Varys first waits its turn to speak and says the question; the answer window starts after.
      const response = await post("/ask", request, (request.timeoutMs ?? 60_000) + askSpeakingMs);
      const parsed = askResponseSchema.safeParse(await response.json());
      if (!parsed.success) {
        throw new ControlError("Varys sent an invalid answer.");
      }
      return parsed.data.answer;
    },
    async inbox(request, signal) {
      const response = await post("/inbox", request, (request.waitMs ?? 25_000) + 10_000, signal);
      const parsed = inboxResponseSchema.safeParse(await response.json());
      return parsed.success ? parsed.data.messages : [];
    },
    async tell(request) {
      const response = await post("/tell", request, 10_000);
      const parsed = tellResponseSchema.safeParse(await response.json());
      return parsed.success ? parsed.data.agent : undefined;
    },
    async reset() {
      await post("/reset", {}, 15_000);
    },
    async notify(request, timeoutMs = 1000) {
      await post("/notify", request, timeoutMs);
    },
  };
}

import { readFile } from "node:fs/promises";
import type { VarysPaths } from "../core/paths.js";
import {
  type AskRequest,
  askResponseSchema,
  type ControlInfo,
  controlFilePath,
  controlInfoSchema,
  errorResponseSchema,
  type LookRequest,
  type NotifyRequest,
  type SayRequest,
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
  async function post(path: string, body: unknown, timeoutMs: number): Promise<Response> {
    const info = await readControlInfo(paths);
    let response: Response;
    try {
      response = await fetch(`http://127.0.0.1:${info.port}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${info.token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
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
    async reset() {
      await post("/reset", {}, 15_000);
    },
    async notify(request, timeoutMs = 1000) {
      await post("/notify", request, timeoutMs);
    },
  };
}

import type { Speech } from "../voice/speech.js";
import { type Routed, type RouteState, stoppedReply } from "./conversation-router.js";

export interface TypedInputParts {
  /** Where spoken words go; typed words go the same way. */
  route: (words: string, state: RouteState) => Promise<Routed>;
  /** Says Varys's own reply. */
  speak: (text: string) => Promise<void>;
  /** Says Claude's answer as it is written. */
  startSpeech: () => Speech;
  log: (line: string) => void;
}

/** Words typed in the terminal view, handled as if they had been said. */
export interface TypedInput {
  /** Resolves once the words are routed; Claude's answer goes on in the background. */
  submit(words: string): Promise<void>;
  /** Stops Claude's work in progress, e.g. when Varys stops. */
  stop(): void;
}

interface Task {
  controller: AbortController;
  speech: Speech;
}

export function createTypedInput(parts: TypedInputParts): TypedInput {
  const tasks = new Set<Task>();

  const stop = () => {
    for (const task of tasks) {
      task.controller.abort();
      task.speech.stop();
    }
  };

  const answer = async (run: Extract<Routed, { answer: unknown }>["answer"]) => {
    const task: Task = { controller: new AbortController(), speech: parts.startSpeech() };
    tasks.add(task);
    const { speech, controller } = task;
    try {
      const text = await run((piece) => speech.write(piece), controller.signal);
      if (controller.signal.aborted) speech.stop();
      else speech.end(text.trim());
    } catch (error) {
      parts.log(`Claude failed: ${(error as Error).message}`);
      speech.end(speech.said() === "" ? "Sorry, something went wrong there." : undefined);
    }
    await speech.done;
    tasks.delete(task);
  };

  return {
    async submit(words) {
      const routed = await parts.route(words, { working: tasks.size > 0 });
      if ("stop" in routed) {
        stop();
        parts.log("stopped Claude's task, as the user asked");
        void parts.speak(stoppedReply);
        return;
      }
      if ("say" in routed) {
        if (routed.say !== "") void parts.speak(routed.say);
        return;
      }
      parts.log("handing it to Claude…");
      void answer(routed.answer);
    },
    stop,
  };
}

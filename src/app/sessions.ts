import type { AgentRegistry } from "../chats/agent-registry.js";
import type { ReadSessionLists } from "../chats/census.js";
import { resumeCommand } from "../chats/resume.js";
import type { Switchboard } from "../chats/switchboard.js";
import type { StatusResponse } from "../control/control-protocol.js";
import type { ControlHandlers } from "../control/control-server.js";
import { type ConversationLog, speakerName } from "../conversation/conversation-log.js";
import { errorMessage } from "../core/unknown.js";
import type { Shelf } from "../memory/shelf.js";
import type { ActivityDetail } from "../server/activity.js";
import type { Approvals } from "./approvals.js";

// The user's own agent sessions, as their hooks report them: a session checks in, says what it
// is doing, finishes a turn and leaves. Varys keeps the list, puts each on the shelf, says the
// answer to what the user told it, and drops a permission question it went on from. Sessions
// whose hooks haven't reported are known from each agent's own list of open sessions, read
// every so often.

export interface SessionHooksParts {
  agents: Pick<AgentRegistry, "get" | "checkIn" | "checkOut" | "update" | "rename" | "find">;
  shelf: Pick<Shelf, "session">;
  switchboard: Pick<Switchboard, "finished" | "unanswered" | "handBack">;
  approvals: Pick<Approvals, "sessionEvent" | "sessionEnded">;
  conversation: Pick<ConversationLog, "add">;
  log: (line: string, detail?: ActivityDetail) => void;
}

export type SessionHooks = Pick<ControlHandlers, "checkIn" | "checkOut" | "status" | "rename">;

export function createSessionHooks(parts: SessionHooksParts): SessionHooks {
  const { agents, shelf, switchboard, approvals, conversation, log } = parts;
  return {
    async checkIn(checkIn) {
      const before = agents.get(checkIn.agent.id);
      const known = before !== undefined && before.state !== "ended";
      const { id, name } = agents.checkIn(checkIn);
      if (!known) log(`${name} checked in`);
      const after = agents.get(id);
      // Only news: the heartbeat checks in every half minute.
      if (after !== undefined && (!known || before?.name !== name)) shelf.session(after);
      return name;
    },
    async checkOut(id, origin) {
      if (origin.sessionId !== undefined) approvals.sessionEnded(origin.sessionId);
      const ended = agents.checkOut(id, origin);
      if (ended !== undefined) shelf.session(ended);
    },
    async status(update): Promise<StatusResponse | undefined> {
      if (update.sessionId !== undefined) approvals.sessionEvent(update.sessionId, update.event);
      const agent = agents.update(update);
      if (agent === undefined) return undefined;
      shelf.session(agent);
      if (update.event === "SessionStart") log(`${agent.name} session started`);
      // It has waited a minute for the user since its turn ended: they didn't see it end.
      if (update.event === "Notification" && update.state === "idle") {
        void switchboard
          .unanswered(agent)
          .then((said) => {
            if (said) log(`said ${agent.name}'s outcome: it was waiting for the user`);
          })
          .catch((error: unknown) =>
            log(`couldn't say ${agent.name}'s outcome: ${errorMessage(error)}`),
          );
        return undefined;
      }
      if (update.event !== "Stop" && update.event !== "agent-turn-complete") return undefined;
      // The user didn't see a turn they started end: the session gets it back once, to tell
      // them itself. Its Stop hook waits for this, a few seconds at most.
      if (update.handsBack === true && update.handedBack !== true) {
        const note = await switchboard.handBack(agent);
        if (note !== undefined) return { handBack: note };
      }
      // Its answer to what the user told it is said; the log still shows it finished.
      // Not awaited: the hook that reported it mustn't wait for the speech.
      void switchboard
        .finished(agent, update.reply, update.handedBack === true ? { handedBack: true } : {})
        .then((said) => {
          if (said) conversation.add(speakerName(agent.name), update.reply ?? "Done.");
        })
        .catch((error: unknown) =>
          log(`couldn't say ${agent.name}'s answer: ${errorMessage(error)}`),
        );
      const resume =
        update.harness === undefined || update.sessionId === undefined
          ? undefined
          : resumeCommand(update.harness, update.sessionId, update.folder);
      log(`${agent.name} finished${update.note === undefined ? "" : `: ${update.note}`}`, {
        kind: "done",
        resume,
      });
      return undefined;
    },
    async rename(who, name) {
      const old = agents.rename(who, name);
      if (old !== undefined) {
        log(`renamed ${old} to ${name}`);
        const renamed = agents.find(name);
        if (renamed !== undefined) shelf.session(renamed);
      }
      return old;
    },
  };
}

export interface SessionListsParts {
  read: ReadSessionLists;
  agents: Pick<AgentRegistry, "list" | "census">;
  shelf: Pick<Shelf, "session">;
  switchboard: Pick<Switchboard, "waitsForAnswer">;
  /** Stops the reading under way, as Varys stops. */
  signal: AbortSignal;
  log: (line: string) => void;
}

/** Reads the agents' lists of open sessions now, and then through `every`, every `ms`. */
export function followSessionLists(
  parts: SessionListsParts,
  every: (ms: number, task: () => Promise<void>, label: string) => void,
  ms: number,
): void {
  const { agents, shelf, switchboard } = parts;
  // An agent with a session open is read at every poll.
  const open = (harness: string) => agents.list().some((agent) => agent.harness === harness);
  const census = async () => {
    for (const { harness, sessions, readAt } of await parts.read(parts.signal, open)) {
      const changes = agents.census(harness, sessions, readAt);
      for (const session of changes.ended) shelf.session(session);
      for (const session of changes.asking) void switchboard.waitsForAnswer(session);
    }
  };
  census().catch((error: unknown) =>
    parts.log(`reading the open sessions failed: ${errorMessage(error)}`),
  );
  every(ms, census, "reading the open sessions");
}

import { rm, writeFile } from "node:fs/promises";
import { agentShortLabel } from "../agents/kinds.js";
import { type AgentRegistry, agentName } from "../chats/agent-registry.js";
import { approveAnswerMs, askApproval, describeToolUse } from "../chats/approve.js";
import { sendsOnlyTo } from "../chats/recipients.js";
import { isPlainSend } from "../chats/sending.js";
import { createStoppedSteps, retryWindowMs } from "../chats/stopped-steps.js";
import type { ControlHandlers } from "../control/control-server.js";
import { errorMessage } from "../core/unknown.js";
import type { Shelf, TaskSession } from "../memory/shelf.js";

// Permission questions asked out loud: a session's "Allow?" (Claude Code's PermissionRequest
// hook runs `varys approve`), and a step auto mode stopped, whose yes waits for Claude's retry.
// A run the user already let send one message, when they set the wait it does, sends that one
// without being asked again: to the people they said yes to, and nobody else.

/** A task Varys started that is still running, so a permission it asks for marks it. */
export interface RunningTask {
  title: string;
  folder: string | undefined;
  session: () => TaskSession;
}

/** A run's one message the user said yes to: which wait it is for, and who it goes to. */
export interface OneSend {
  /** E.g. "the wait for anna_arrived". */
  about: string;
  /** Who the user said yes to, e.g. "Anna Example <anna@example.com>". */
  to: readonly string[];
}

export interface ApprovalsParts {
  agents: Pick<AgentRegistry, "whose">;
  shelf: Pick<Shelf, "task">;
  /** Tasks Varys started that are still running, by shelf id. */
  running: ReadonlyMap<string, RunningTask>;
  /** Varys's own folder, where a task without one runs. */
  home: string;
  /** The file that wakes the PreToolUse hook while a yes waits for its retry. */
  retryFile: string;
  /** Asks the user out loud and resolves with what they say. */
  ask: ControlHandlers["ask"];
  /** Whether the user wants these questions out loud; off leaves them on the chat's screen. */
  spokenApprovals: boolean;
  log: (line: string) => void;
  /** Notes it in the recent events, e.g. that a message went out without asking again. */
  note?: (line: string) => void;
  now: () => number;
}

export interface Approvals {
  approve: ControlHandlers["approve"];
  allowed: ControlHandlers["allowed"];
  /** A session's hooks reported `event`: a question it went on from is out of date. */
  sessionEvent(sessionId: string, event: string | undefined): void;
  /** A session ended: its questions are out of date. */
  sessionEnded(sessionId: string): void;
  /** The user spoke to the session: a step it is stopped on next is asked about again. */
  heardFrom(sessionId: string): void;
  /**
   * Lets the run with this id (its VARYS_RUN) send one message to the people the user named
   * without asking, as they said when they set the wait it does. A send to anyone else is asked.
   * The returned function takes the allowance back, used or not: call it when the run ends.
   */
  allowOneSend(runId: string, send: OneSend): () => void;
  /** Removes the retry file once nothing writes it any more: a yes dies with Varys. */
  close(): Promise<void>;
}

/** Hook events after which a session has moved on from a permission question. */
const movedOnEvents = new Set(["Stop", "StopFailure", "UserPromptSubmit", "agent-turn-complete"]);

export function createApprovals(parts: ApprovalsParts): Approvals {
  const { agents, shelf, running, log } = parts;
  /** Permission questions still being asked, by session id, until that session moves on. */
  const asked = new Map<string, Set<AbortController>>();
  /** Runs that may still send one message without asking, by run id: what each one is. */
  const oneSend = new Map<string, OneSend>();
  /** Writes and removes the file that wakes the PreToolUse hook, one change at a time. */
  let retryFile: Promise<void> = Promise.resolve();
  /** Steps auto mode stopped: a yes said to one waits here for Claude's retry. */
  const stoppedSteps = createStoppedSteps({
    now: parts.now,
    onWaiting: (waiting) => {
      const file = parts.retryFile;
      retryFile = retryFile
        .then(() => (waiting ? writeFile(file, "", { mode: 0o600 }) : rm(file, { force: true })))
        .catch((error: unknown) => log(`couldn't update ${file}: ${errorMessage(error)}`));
    },
  });

  function stopAsking(sessionId: string): void {
    for (const asking of asked.get(sessionId) ?? []) asking.abort();
  }

  return {
    async approve(
      { toolName, toolInput, sessionId, folder, run, stopped, programs, harness },
      signal,
    ) {
      const agent = agents.whose({
        sessionId,
        folder,
      });
      // "backend", without the words of its first task; "Codex" from a Codex session's hook.
      const label = agentShortLabel(harness) ?? "Claude";
      const who =
        agent?.name.split(", ")[0] ??
        (run !== undefined || folder === undefined ? label : agentName(label, folder));
      const action = describeToolUse(toolName, toolInput, programs);
      // The user said yes to this one message when they set the wait, so it isn't asked again.
      // Only once, only a plain send and only to whom they said yes to: paying, ordering,
      // deleting, pushing or a message to anyone else is still asked.
      const allowance = run === undefined ? undefined : oneSend.get(run);
      const plainSend =
        allowance !== undefined && isPlainSend({ toolName, toolInput, stopped, programs });
      const toThem = plainSend && sendsOnlyTo({ toolName, toolInput }, allowance.to);
      if (plainSend && !toThem) {
        log(
          `${who} may be sending to someone the user didn't say yes to, so it is asked: ${action}`,
        );
      }
      if (run !== undefined && allowance !== undefined && toThem) {
        oneSend.delete(run);
        if (stopped !== undefined && sessionId !== undefined) {
          stoppedSteps.allow({ sessionId, toolName, toolInput });
          const expiry = setTimeout(() => stoppedSteps.waiting(), retryWindowMs + 1000);
          expiry.unref?.();
        }
        const line = `sent without asking again, as the user said when setting ${allowance.about}: ${action}`;
        log(`${who} ${line}`);
        parts.note?.(`${who} ${line}`);
        return { decision: "allow", answer: "" };
      }
      if (!parts.spokenApprovals) {
        log(`${who} asked to ${action}: not asked out loud, as spoken approvals are off`);
        return { decision: "unclear", answer: "" };
      }
      // Auto mode already stopped this step. After a no, or no answer, Claude often tries another
      // way to do the same thing: that isn't asked again until the user talks to the session.
      const step =
        stopped === undefined || sessionId === undefined
          ? undefined
          : { sessionId, toolName, toolInput };
      if (step !== undefined && stoppedSteps.hushed(step.sessionId)) {
        log(`auto mode stopped ${who} from doing this, not asked again: ${action}`);
        return { decision: "unclear", answer: "" };
      }
      // A task Varys started asks too: it shows as needing the user until answered.
      const task =
        run !== undefined
          ? [...running].reverse().find(([, each]) => {
              const where = each.folder ?? parts.home;
              return folder === undefined || folder === where;
            })
          : undefined;
      if (task !== undefined) {
        const [id, each] = task;
        shelf.task(id, each.title, "approval", `asks to ${action}`, each.folder, each.session());
      }
      const asking = new AbortController();
      const stop = () => asking.abort();
      signal.addEventListener("abort", stop, { once: true });
      const pending = sessionId === undefined ? undefined : (asked.get(sessionId) ?? new Set());
      if (sessionId !== undefined && pending !== undefined) {
        pending.add(asking);
        asked.set(sessionId, pending);
      }
      try {
        const result = await askApproval(
          (question) =>
            parts.ask(question, {
              timeoutMs: approveAnswerMs,
              // The user must hear exactly what they are allowing.
              exact: true,
              // And only they can allow it: not a TV or a guest, once Varys knows their voice.
              yours: true,
              signal: asking.signal,
              agent,
            }),
          who,
          action,
          asking.signal,
        );
        const outcome = asking.signal.aborted
          ? "answered on screen"
          : result.decision === "allow"
            ? step === undefined
              ? "allowed"
              : "allowed, so it may try again"
            : result.decision === "deny"
              ? "not allowed"
              : run !== undefined || step !== undefined
                ? "no clear answer, so not allowed"
                : "no clear answer, left on screen";
        log(
          step === undefined
            ? `${who} asked to ${action}: ${outcome}`
            : `auto mode stopped ${who} from doing this (${stopped}): ${action}: ${outcome}`,
        );
        if (step !== undefined && !asking.signal.aborted) {
          if (result.decision === "allow") {
            stoppedSteps.allow(step);
            // Gone unused, the yes stops waking the PreToolUse hook.
            const expiry = setTimeout(() => stoppedSteps.waiting(), retryWindowMs + 1000);
            expiry.unref?.();
          } else {
            stoppedSteps.hush(step.sessionId);
          }
        }
        return asking.signal.aborted ? { decision: "unclear", answer: "" } : result;
      } finally {
        signal.removeEventListener("abort", stop);
        if (task !== undefined && running.has(task[0])) {
          const [id, each] = task;
          shelf.task(id, each.title, "working", undefined, each.folder, each.session());
        }
        pending?.delete(asking);
        if (sessionId !== undefined && pending?.size === 0) asked.delete(sessionId);
      }
    },

    async allowed(step) {
      const yes = stoppedSteps.take(step);
      if (yes)
        log(`let through what the user allowed: ${describeToolUse(step.toolName, step.toolInput)}`);
      return yes;
    },

    sessionEvent(sessionId, event) {
      // The session went on (the user answered on screen and it finished or got a new prompt),
      // so a permission question for it is out of date.
      if (movedOnEvents.has(event ?? "")) stopAsking(sessionId);
      // The user typed to the session: a step it gets stopped on next is asked about again.
      if (event === "UserPromptSubmit") stoppedSteps.unhush(sessionId);
    },

    sessionEnded(sessionId) {
      stopAsking(sessionId);
    },

    heardFrom(sessionId) {
      stoppedSteps.unhush(sessionId);
    },

    allowOneSend(runId, send) {
      oneSend.set(runId, send);
      return () => {
        if (oneSend.get(runId) === send) oneSend.delete(runId);
      };
    },

    async close() {
      await retryFile;
      await rm(parts.retryFile, { force: true }).catch(() => {});
    },
  };
}

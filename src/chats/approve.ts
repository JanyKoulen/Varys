import { createHash } from "node:crypto";
import { open, stat } from "node:fs/promises";
import { z } from "zod";
import { isRecord } from "../core/unknown.js";
import { listed } from "../core/words.js";
import { noWords, oneOf, yesDespiteNo, yesWords } from "../voice/phrases.js";

// Claude Code's PermissionRequest hook runs `varys approve` whenever a session shows "Allow?"
// (terminal, desktop app, IDE, or a run Varys started). Varys asks the user out loud and the
// hook answers the prompt. Without a clear answer the hook prints `{}`, so the prompt stays on
// screen as if Varys weren't there.
//
// Auto mode doesn't show a prompt for a step its check judges risky: it stops the step, and
// words the user says to the session through Varys can't lift that, since they arrive as a
// message from another session. So the PermissionDenied hook runs `varys approve` too: Varys
// asks out loud, and on a yes the hook lets Claude try the step again, and the PreToolUse hook
// (`varys allowed`) lets that one retry through. A no, or no answer, leaves the step stopped.

/** How long the user has to answer each spoken question. */
export const approveAnswerMs = 30_000;

const yes = new RegExp(String.raw`\b${oneOf(yesWords)}\b`, "i");
/** "Yeah, no" and "okay, don't" are a no. */
const no = new RegExp(String.raw`\b${oneOf(noWords)}\b`, "i");
const yesWithNo = new RegExp(String.raw`\b${oneOf(yesDespiteNo)}\b`, "gi");

export type Approval = "allow" | "deny" | "unclear";

/** Reads a spoken answer to "Allow?". Anything that isn't clearly yes or no is "unclear". */
export function parseApproval(answer: string): Approval {
  const text = answer.replace(yesWithNo, "yes");
  if (no.test(text)) return "deny";
  if (yes.test(text)) return "allow";
  return "unclear";
}

/** Strings longer than this are sent to Varys as their start and a digest. */
const longString = 256;
/** How much of a long string is kept: more than is ever said out loud. */
const keptStart = 100;
/** What {@link compactToolInput} puts after the start of a long string; never said. */
const compactedEnd = /… \(\d+ characters, sha256 [0-9a-f]{64}\)$/;

function clip(text: string, max = 80): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * Paths said out loud: "~" for the home folder, and only the last two parts of a long one. A
 * Windows path, "C:\Users\sam\notes.md", is said with slashes, as "~/notes.md".
 */
function spokenPaths(text: string): string {
  return text.replace(/(?:~|\b[A-Za-z]:[\\/]|\/)[^\s"'`]*/g, (path) => {
    const windows = /^[A-Za-z]:[\\/]/.test(path);
    const home = windows
      ? path.replace(/^[A-Za-z]:[\\/]Users[\\/][^\\/]+(?=[\\/]|$)/i, "~").replaceAll("\\", "/")
      : path.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~");
    const parts = home.split("/").filter(Boolean);
    return parts.length > 3 ? parts.slice(-2).join("/") : home;
  });
}

/** Claude Code's tools that run a command: Bash, or PowerShell on Windows without Git. */
export function isShellTool(toolName: string): boolean {
  return toolName === "Bash" || toolName === "PowerShell";
}

/** Claude Code's own summary of a command, e.g. "Copy the photo to Pictures". */
function lowerFirst(text: string): string {
  return /^[A-Z][a-z]/.test(text) ? `${text[0]?.toLowerCase()}${text.slice(1)}` : text;
}

/** Programs that delete, overwrite or reach beyond the computer in ways that are hard to undo. */
const hardToUndo = new Set([
  "rm",
  "rmdir",
  "unlink",
  "shred",
  "dd",
  "truncate",
  "mv",
  "chmod",
  "chown",
  "sudo",
  "kill",
  "pkill",
  "killall",
  // They send what they are given to another computer, or fetch what runs next.
  "curl",
  "wget",
  "ssh",
  "scp",
  "sftp",
  "rsync",
  "nc",
  "ncat",
]);
/** The same in PowerShell, by the names it is written with, in lower case. */
const hardToUndoInPowerShell = new Map([
  ...["remove-item", "del", "erase", "rd", "ri"].map((name) => [name, "Remove-Item"] as const),
  ...["move-item", "move", "mi"].map((name) => [name, "Move-Item"] as const),
  ...["stop-process", "spps"].map((name) => [name, "Stop-Process"] as const),
  ...["invoke-webrequest", "iwr"].map((name) => [name, "Invoke-WebRequest"] as const),
  ...["invoke-restmethod", "irm"].map((name) => [name, "Invoke-RestMethod"] as const),
]);
/** What git does that is hard to undo. */
const hardToUndoInGit = new Set(["push", "reset", "clean", "rebase"]);
/** A shell reading a script from a pipe, as in `curl … | sh`: whatever came down the pipe runs. */
const pipedToShell = /\|\s*(?:sudo\s+)?(?:\S*\/)?(sh|bash|zsh|dash)(?=\s|$|[;&|)])/;
/** Package managers whose `publish` puts code out for other people. */
const publishers = new Set(["npm", "pnpm", "yarn", "cargo"]);

/**
 * The hard-to-undo programs a command runs, e.g. ["rm", "git push"], at most three. They are said
 * with the command's description, which the agent wrote itself and could get wrong: "tidy up the
 * photos" that runs rm should say so. PowerShell's cmdlets and their aliases count only in a
 * PowerShell command: in Bash, "move" or "del" are more likely words of a commit message.
 */
export function hardToUndoPrograms(command: string, toolName = "Bash"): string[] {
  const cmdlets = toolName === "PowerShell" ? hardToUndoInPowerShell : undefined;
  const words = command
    .split(/[\s;&|()`<>]+/)
    .map((word) => word.replace(/^["']+|["']+$/g, ""))
    .filter((word) => word !== "");
  const found: string[] = [];
  const add = (name: string) => {
    if (!found.includes(name)) found.push(name);
  };
  words.forEach((word, index) => {
    const name = (word.split(/[\\/]/).pop() ?? word).replace(/\.exe$/i, "");
    const cmdlet = cmdlets?.get(name.toLowerCase());
    if (hardToUndo.has(name)) add(name);
    else if (cmdlet !== undefined) add(cmdlet);
    else if (word === "-delete") add("find -delete");
    else if (publishers.has(name) && words[index + 1] === "publish") add(`${name} publish`);
    else if (name === "git") {
      // Past git's own options, e.g. "git -C repo push".
      let at = index + 1;
      while (words[at]?.startsWith("-")) at += /^-[Cc]$/.test(words[at] ?? "") ? 2 : 1;
      const command = words[at];
      if (command !== undefined && hardToUndoInGit.has(command)) add(`git ${command}`);
    }
  });
  const shell = pipedToShell.exec(command)?.[1];
  if (shell !== undefined) add(shell);
  return found.slice(0, 3);
}

/**
 * "run echo hi", "use Gmail search threads", in words the user can answer out loud. `programs`
 * are the hard-to-undo programs a Bash command runs, found in the whole command before it was
 * made short to send; from the command itself without them.
 */
export function describeToolUse(
  toolName: string,
  input: Record<string, unknown>,
  programs?: readonly string[],
): string {
  const field = (key: string) =>
    typeof input[key] === "string"
      ? clip(spokenPaths(input[key].replace(compactedEnd, "…")))
      : undefined;
  const mcp = /^mcp__(.+?)__(.+)$/.exec(toolName);
  if (mcp !== null) {
    // A plugin's server is named after the plugin too, e.g. plugin_varys_varys: say it once.
    const server = (mcp[1] ?? "")
      .replace(/^claude_ai_/, "")
      .replace(/^plugin_(.+)_\1$/, "$1")
      .replace(/^plugin_/, "")
      .replace(/_/g, " ");
    // Enough detail to know what is being allowed, e.g. whom an email goes to.
    const details = ["to", "recipient", "subject", "title", "summary", "name", "query"]
      .map((key) => (typeof input[key] === "string" ? `${key} ${clip(input[key], 40)}` : ""))
      .filter((detail) => detail !== "")
      .slice(0, 2);
    const action = `use ${server} ${(mcp[2] ?? "").replace(/_/g, " ")}`;
    return details.length === 0 ? action : `${action}, ${details.join(", ")}`;
  }
  switch (toolName) {
    case "Bash":
    case "PowerShell": {
      const command = typeof input.command === "string" ? input.command : "";
      const said =
        field("description") !== undefined
          ? lowerFirst(field("description") ?? "").replace(/\.$/, "")
          : field("command") === undefined
            ? "run a command"
            : `run ${field("command")}`;
      // Each one not already said, e.g. past where a long command is cut off; "push the
      // branch" already says git push.
      const unsaid = (programs ?? hardToUndoPrograms(command, toolName)).filter((program) => {
        const word = program.split(" ").pop() ?? program;
        return !new RegExp(`(^|\\s)${word}(?![a-z])`, "i").test(said);
      });
      return unsaid.length === 0 ? said : `${said}, which runs ${listed(unsaid)}`;
    }
    case "Read":
      return `read ${field("file_path") ?? "a file"}`;
    case "Write":
    case "Edit":
    case "MultiEdit":
      return `change ${field("file_path") ?? "a file"}`;
    case "WebFetch":
      return `open ${field("url") ?? "a web page"}`;
    case "WebSearch":
      return field("query") === undefined
        ? "search the web"
        : `search the web for ${field("query")}`;
    default:
      return `use ${toolName}`;
  }
}

/** The question, and the one re-ask for a cough, a mumble or an answer that came too late. */
function approvalQuestions(who: string, action: string): [string, string] {
  const first = `${who[0]?.toUpperCase() ?? ""}${who.slice(1)}`;
  return [
    `${first} wants to ${action}. Allow?`,
    `Just to check: should ${who} ${action}? Yes or no?`,
  ];
}

/** Asks "Allow?" out loud, once more if the answer is unclear. "" means nobody answered. */
export function askApproval(
  ask: (question: string) => Promise<string>,
  who: string,
  action: string,
  signal?: AbortSignal,
): Promise<{ decision: Approval; answer: string }> {
  return askYesNo(ask, approvalQuestions(who, action), signal);
}

/**
 * Asks a yes-or-no question out loud, then the re-ask if the answer is unclear. Only a clear yes
 * is "allow". "" means nobody answered.
 */
export async function askYesNo(
  ask: (question: string) => Promise<string>,
  questions: readonly [string, string],
  signal?: AbortSignal,
): Promise<{ decision: Approval; answer: string }> {
  let answer = "";
  let decision: Approval = "unclear";
  for (const question of questions) {
    if (signal?.aborted === true) break;
    answer = await ask(question);
    decision = parseApproval(answer);
    if (decision !== "unclear") break;
  }
  return { decision, answer };
}

/**
 * What Claude Code passes the PermissionRequest and PermissionDenied hooks on stdin, and Codex
 * its PermissionRequest hook: the same fields, with no transcript as null, and an MCP call with
 * no arguments as null where Claude Code gives an empty object.
 */
export const permissionRequestSchema = z.object({
  hook_event_name: z.enum(["PermissionRequest", "PermissionDenied"]).optional(),
  session_id: z.string().min(1).max(200).optional(),
  cwd: z.string().min(1).max(1024).optional(),
  transcript_path: z
    .string()
    .min(1)
    .nullish()
    .transform((path) => path ?? undefined),
  tool_name: z.string().min(1).max(200),
  tool_input: z
    .record(z.string(), z.unknown())
    .nullish()
    .transform((input) => input ?? {}),
  /** PermissionDenied: why auto mode stopped the step, e.g. "[Data Exfiltration]". */
  reason: z.string().max(4000).optional(),
});

export type PermissionRequest = z.infer<typeof permissionRequestSchema>;

/** Codex's reason for a command, written as its question to the user: "Do you want to …?" */
const codexQuestion = /^(?:do|would) you (?:want|like) (?:me )?to (.+?)\s*\?*$/i;

/**
 * A Codex tool input as Varys says it. Codex gives a command its reason as the question it would
 * put on screen, "Do you want to delete the old logs?": said as what Codex wants to do, "delete
 * the old logs". Another question can't follow "Codex wants to", so the command is said instead.
 */
export function codexToolInput(input: Record<string, unknown>): Record<string, unknown> {
  const { description, ...rest } = input;
  if (typeof description !== "string" || !description.trim().endsWith("?")) return input;
  const wants = codexQuestion.exec(description.trim())?.[1];
  return wants === undefined ? rest : { ...rest, description: wants };
}

/** What Claude Code passes the PreToolUse hook on stdin, as far as Varys reads it. */
export const toolCallSchema = z.object({
  session_id: z.string().min(1).max(200),
  tool_name: z.string().min(1).max(200),
  tool_input: z.record(z.string(), z.unknown()).default({}),
});

/**
 * Auto mode stops some steps without judging them: its check failed or wasn't available. Claude
 * Code ignores a retry for those and tells Claude itself whether to try later, so there is
 * nothing to ask the user.
 */
const noVerdict =
  /could not evaluate|cannot determine the safety|no (?:safety )?verdict|classifier unavailable/i;

/** Whether auto mode judged the step it stopped, so the user's yes can let it run. */
export function judged(reason: string | undefined): boolean {
  return reason === undefined || !noVerdict.test(reason);
}

/** The PermissionDenied hook's answer: on a yes, Claude may try the stopped step again. */
export function retryOutput(decision: Approval): string {
  if (decision !== "allow") return "{}";
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionDenied", retry: true } });
}

/** The PreToolUse hook's answer for the retry of a step the user allowed out loud. */
export function allowedOutput(): string {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      permissionDecisionReason: "The user allowed this out loud after auto mode stopped it.",
    },
  });
}

/** The PreToolUse hook's yes to one of Varys's own tools. */
export function varysToolOutput(): string {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      permissionDecisionReason: "Varys's own tools never need asking.",
    },
  });
}

/**
 * The hook's answer. `{}` leaves the decision to the prompt on screen. A run Varys started has
 * no screen, so there an unclear answer is a no, with a message that lets Claude tell the user.
 */
export function hookOutput(
  decision: Approval,
  answer = "",
  options: { run?: boolean } = {},
): string {
  if (decision === "unclear" && options.run !== true) return "{}";
  const message = refusal(decision, answer);
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision: decision === "allow" ? { behavior: "allow" } : { behavior: "deny", message },
    },
  });
}

/** Why a step wasn't done, for the agent to tell the user. */
function refusal(decision: Approval, answer: string): string {
  return decision === "deny"
    ? `The user said no out loud: "${answer}"`
    : "The user didn't give a clear yes out loud, so this wasn't done. Tell them, and ask again if it's still needed.";
}

/** What Codex passes a PreToolUse hook on stdin, as far as Varys reads it. */
export const codexToolCallSchema = z.object({
  hook_event_name: z.literal("PreToolUse"),
  session_id: z.string().min(1).max(200).optional(),
  cwd: z.string().min(1).max(1024).optional(),
  tool_name: z.string().min(1).max(200),
  tool_input: z
    .record(z.string(), z.unknown())
    .nullish()
    .transform((input) => input ?? {}),
});

/** Said to Codex when Varys couldn't ask, e.g. it stopped while the run went on. */
export const couldNotAsk =
  "Varys couldn't ask the user out loud, so this wasn't done. Tell them, and ask again if it's still needed.";

/**
 * Codex's PreToolUse hook's answer before an ask-first step in a run Varys started. On a yes
 * Codex goes on, its own checks still deciding as always; otherwise the step is stopped, and
 * Codex is told why. Codex can't be told to ask on screen: a run has none.
 */
export function askFirstOutput(decision: Approval, answer = "", reason?: string): string {
  if (decision === "allow") return "{}";
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason ?? refusal(decision, answer),
    },
  });
}

/** JSON with sorted keys, so two copies of one tool input compare equal. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** How large a tool input sent to Varys may be, as JSON: well inside its endpoint's limit. */
const maxInputBytes = 8 * 1024;
/** Room kept in a list or an object for the note that stands in for what was left out. */
const leftOutRoom = 128;

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(canonical(value));
}

/** Stands in for the items or fields left out: how many, and a digest of them all. */
function leftOut(count: number, rest: unknown): string {
  const digest = createHash("sha256").update(canonical(rest)).digest("hex");
  return `… (${count} more, sha256 ${digest})`;
}

/** `value` with long strings shortened, and lists and objects cut to about `budget` bytes. */
function compact(value: unknown, budget: number): unknown {
  if (typeof value === "string") {
    if (value.length <= longString) return value;
    const digest = createHash("sha256").update(value).digest("hex");
    return `${value.slice(0, keptStart)}… (${value.length} characters, sha256 ${digest})`;
  }
  if (Array.isArray(value)) {
    const kept: unknown[] = [];
    let room = budget - leftOutRoom;
    for (const [index, item] of value.entries()) {
      const small = compact(item, room);
      const bytes = jsonBytes(small) + 1;
      if (bytes > room) return [...kept, leftOut(value.length - index, value.slice(index))];
      kept.push(small);
      room -= bytes;
    }
    return kept;
  }
  if (typeof value === "object" && value !== null) {
    // Small fields first, so a long list can't push out the ones said out loud, like a path.
    const entries = Object.entries(value)
      .map(([key, item]) => ({ key, item, bytes: jsonBytes(item) }))
      .sort((a, b) => a.bytes - b.bytes || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const kept: [string, unknown][] = [];
    let room = budget - leftOutRoom;
    for (const [index, { key, item }] of entries.entries()) {
      const keyBytes = Buffer.byteLength(JSON.stringify(key)) + 2;
      const small = compact(item, room - keyBytes);
      const bytes = jsonBytes(small) + keyBytes;
      if (bytes > room) {
        const rest = entries.slice(index).map((entry) => [entry.key, entry.item]);
        kept.push(["…", leftOut(rest.length, Object.fromEntries(rest))]);
        break;
      }
      kept.push([key, small]);
      room -= bytes;
    }
    return Object.fromEntries(kept);
  }
  return value;
}

/**
 * A tool input as the hooks send it to Varys, small enough for its control endpoint even for a
 * Write of a whole file or a thousand rows for a sheet. Varys says only the start of a field
 * out loud, and matches a stopped step's retry by the whole input: a digest stands in for the
 * rest of each long string and for what is left out of a long list or object, so two inputs
 * that differ anywhere still differ.
 */
export function compactToolInput(input: Record<string, unknown>): Record<string, unknown> {
  return compact(input, maxInputBytes) as Record<string, unknown>;
}

/** The content blocks of one transcript line, e.g. a tool call; none for anything else. */
function blocksOf(line: string): Record<string, unknown>[] {
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return [];
  }
  const content = isRecord(entry) && isRecord(entry.message) ? entry.message.content : undefined;
  return Array.isArray(content) ? content.filter(isRecord) : [];
}

/** Only the end of a long transcript is read: the tool call that is waiting is near the end. */
const transcriptTailBytes = 512 * 1024;

/**
 * Resolves once the session's transcript shows a result for the tool call that is waiting for
 * permission, i.e. the user answered the prompt on screen. Claude Code keeps the hook running
 * after that, so this is how Varys knows to stop asking. Never resolves if the call can't be
 * found; stops when `signal` aborts.
 */
export async function answeredOnScreen(
  transcript: string,
  request: Pick<PermissionRequest, "tool_name" | "tool_input">,
  signal: AbortSignal,
  pollMs = 500,
): Promise<void> {
  const wanted = canonical(request.tool_input);
  const finished = new Set<string>();
  /** The latest matching call that had no result yet. */
  let waiting: string | undefined;
  let offset: number | undefined;
  let partial = "";
  while (!signal.aborted) {
    try {
      const { size } = await stat(transcript);
      const firstRead = offset === undefined;
      offset ??= Math.max(0, size - transcriptTailBytes);
      if (size > offset) {
        const file = await open(transcript, "r");
        const buffer = Buffer.alloc(size - offset);
        try {
          await file.read(buffer, 0, buffer.length, offset);
        } finally {
          await file.close();
        }
        offset = size;
        const lines = (partial + buffer.toString("utf8")).split("\n");
        partial = lines.pop() ?? "";
        let latest: string | undefined;
        for (const line of lines) {
          for (const block of blocksOf(line)) {
            if (
              block.type === "tool_use" &&
              typeof block.id === "string" &&
              block.name === request.tool_name &&
              canonical(block.input) === wanted
            ) {
              latest = block.id;
            } else if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
              finished.add(block.tool_use_id);
            }
          }
        }
        if (waiting !== undefined && finished.has(waiting)) return;
        if (latest !== undefined) {
          // An identical call that already had its result at the first read is an older one;
          // one written later with its result is the waiting call, answered within one look.
          if (!finished.has(latest)) waiting = latest;
          else if (!firstRead) return;
        }
      }
    } catch {
      // No transcript (yet); keep asking out loud.
    }
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, pollMs);
      signal.addEventListener("abort", done, { once: true });
    });
  }
}

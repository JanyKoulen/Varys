import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { checkEditPath, checkName, checkShellPrefix } from "../agents/grants.js";
import { customEventNamePattern, reservedEventNames } from "../core/events.js";
import type { ToolGrant } from "../core/providers.js";
import { closestName } from "../core/spelling.js";
import { parseDuration } from "./duration.js";

// Reads a routine file: Markdown with a small front matter that says what it runs on (an event, a
// phrase, a schedule), which agent runs it, what tools it may use and whether it gets a camera
// frame, followed by the instructions for the agent. Users learn the format from
// plugin/skills/varys/references/routine-format.md. A routine is the user's own text, so everything
// in it is checked before Varys runs it.

export const weekdays = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
export type Weekday = (typeof weekdays)[number];

export type Schedule = { every: number } | { at: string[]; days?: Weekday[] };

export type Trigger =
  | { on: "person_entered" | "person_left" }
  | { on: "user_said"; phrases?: string[] }
  | { on: "agent_notification"; sources?: string[] }
  | { on: "schedule"; schedule: Schedule }
  /** A custom event, e.g. `on: lights_on` or one an agent sends with `varys emit`. */
  | { on: "event"; event: string };

export interface Routine {
  name: string;
  trigger: Trigger;
  /** Plain-English instructions for the agent: the body of the file. */
  instructions: string;
  tools: ToolGrant[];
  /** Attach one camera frame: from the device that triggered the routine, or a named device. */
  attachFrame: false | { deviceId?: string };
  /**
   * The place it belongs to: it fires only for what happens there, and speaks there when its
   * event happened nowhere in particular, e.g. a schedule. Unset means every place.
   */
  place?: string;
  /** Which agent runs it. Unset means the configured default. */
  agent?: string;
  /** Spoken the moment the routine fires, before the agent starts. */
  greeting?: string;
  /** Overrides the agent's configured model for this routine. */
  model?: string;
  cooldownMs: number;
  timeoutMs: number;
  maxTurns?: number;
  enabled: boolean;
}

const routineNamePattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const maxInstructionsLength = 8000;
const defaultTimeoutMs = 120_000;
const maxTimeoutMs = 15 * 60_000;
const minEveryMs = 60_000;

/** Longest `every` or `cooldown`: past this, dates stop being dates and timers misfire. */
const maxDurationMs = 366 * 86_400_000;

const duration = () => {
  const looks = "must look like 30s, 10m, 3h or 1d";
  return z.string({ error: looks }).transform((text, context) => {
    const ms = parseDuration(text);
    if (ms === undefined) {
      context.addIssue({ code: "custom", message: looks });
      return z.NEVER;
    }
    if (ms > maxDurationMs) {
      context.addIssue({ code: "custom", message: "can be at most 366d" });
      return z.NEVER;
    }
    return ms;
  });
};

/** A 24-hour time, "08:30" or "8:30", kept as "08:30". */
const clock = z
  .string({ error: 'times must look like "08:30", in quotes' })
  .transform((time, context) => {
    if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(time)) {
      context.addIssue({
        code: "custom",
        message: `"${time}" isn't a time; times look like "08:30", in 24-hour time`,
      });
      return z.NEVER;
    }
    return time.padStart(5, "0");
  });

const dayNames: Record<string, Weekday> = Object.fromEntries(
  ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"].flatMap(
    (name, index) => {
      const day = weekdays[index] as Weekday;
      return [
        [name, day],
        [day, day],
      ];
    },
  ),
);
/** A day as `mon` or `monday`, in any case. */
const day = z
  .string({ error: "days must be mon, tue, wed, thu, fri, sat or sun" })
  .transform((text, context) => {
    const found = dayNames[text.trim().toLowerCase()];
    if (found === undefined) {
      context.addIssue({
        code: "custom",
        message: `"${text}" isn't a day; use mon, tue, wed, thu, fri, sat or sun`,
      });
      return z.NEVER;
    }
    return found;
  });
/**
 * One value or a list of them, as a list. The value is wrapped before it is checked, rather than
 * tried both ways, so a bad one is reported for what is wrong with it.
 */
const oneOrMany = <T extends z.ZodType>(schema: T) =>
  z.preprocess(
    (value) => (Array.isArray(value) ? value : [value]),
    z.array(schema).min(1, "needs at least one entry"),
  );
const word = z.string().regex(/^[A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*$/, "use letters, digits, - or _");
const modelId = z
  .string()
  .trim()
  .min(1, "must be a model id like haiku or gpt-5.4-mini")
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/, "must be a model id like haiku or gpt-5.4-mini")
  .max(128, "must be at most 128 characters");

const toolEntry = z.union(
  [
    z.enum(["user", "read", "web", "browser"]),
    z.strictObject({ edit: oneOrMany(z.string().min(1)) }),
    z.strictObject({ shell: z.string().min(1) }),
    z.strictObject({
      mcp: z.string().regex(/^[^/\s]+(\/[^/\s]+)?$/, "use server or server/tool"),
    }),
    z.strictObject({ browser: oneOrMany(word) }),
  ],
  {
    error:
      "each tool must be user, read, web or browser, or one of edit: <paths>, shell: <command>, mcp: <server or server/tool>, browser: <tools>",
  },
);

const builtInTriggers = [
  "person_entered",
  "person_left",
  "user_said",
  "agent_notification",
  "schedule",
] as const;
const customEventName = z
  .string()
  .regex(
    customEventNamePattern,
    `must be ${builtInTriggers.join(", ")} or an event name of lowercase letters, digits, _ or -`,
  )
  .refine((name) => !reservedEventNames.includes(name), "is one of Varys's own events");

const frontmatter = z.strictObject(
  {
    on: z.union([z.enum(builtInTriggers), customEventName], {
      error: (issue) =>
        issue.input === undefined
          ? `is required: when the routine runs, e.g. ${builtInTriggers.join(", ")} or an event name`
          : undefined,
    }),
    place: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "must be a place name from config.json, e.g. garage")
      .exactOptional(),
    /** Before places, this named cameras and microphones. Events now come from places. */
    devices: z.unknown().exactOptional(),
    phrases: oneOrMany(z.string().min(1).max(200)).exactOptional(),
    sources: oneOrMany(z.string().min(1).max(64)).exactOptional(),
    every: duration().exactOptional(),
    at: oneOrMany(clock).exactOptional(),
    days: oneOrMany(day).exactOptional(),
    tools: z.array(toolEntry, { error: "must be a list, e.g. tools: [read]" }).default([]),
    attach_frame: z.union([z.boolean(), z.string().min(1).max(128)]).default(false),
    agent: z.string().min(1).max(64).exactOptional(),
    greeting: z
      .string()
      .trim()
      .min(1, "needs text to say")
      .max(500, "must be at most 500 characters")
      .exactOptional(),
    model: modelId.exactOptional(),
    cooldown: duration().exactOptional(),
    timeout: duration().exactOptional(),
    max_turns: z
      .number({ error: "must be a whole number from 1 to 100" })
      .int("must be a whole number from 1 to 100")
      .min(1, "must be a whole number from 1 to 100")
      .max(100, "must be a whole number from 1 to 100")
      .exactOptional(),
    enabled: z.boolean({ error: "must be true or false" }).default(true),
  },
  {
    error: (issue) => {
      if (issue.code === "unrecognized_keys") return unknownSettings(issue.keys);
      if (issue.code === "invalid_type") {
        return "the frontmatter must be key: value lines, such as on: person_entered";
      }
      return undefined;
    },
  },
);

/** `"cooldwn" isn't a routine setting; did you mean "cooldown"?`, for each key not known. */
function unknownSettings(keys: readonly string[]): string {
  const known = Object.keys(frontmatter.shape);
  return keys
    .map((key) => {
      const meant = closestName(key, known);
      return meant === undefined
        ? `"${key}" isn't a routine setting`
        : `"${key}" isn't a routine setting; did you mean "${meant}"?`;
    })
    .join("; ");
}

type Frontmatter = z.infer<typeof frontmatter>;

export type RoutineResult = { ok: true; routine: Routine } | { ok: false; errors: string[] };

function splitFrontmatter(text: string): { yaml: string; body: string } | undefined {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/.exec(text);
  if (match === null) {
    return undefined;
  }
  return { yaml: match[1] ?? "", body: match[2] ?? "" };
}

function toGrants(entries: Frontmatter["tools"]): ToolGrant[] {
  const grants: ToolGrant[] = [];
  const mcpTools = new Map<string, string[] | undefined>();
  for (const entry of entries) {
    if (typeof entry === "string") {
      grants.push({ kind: entry });
    } else if ("edit" in entry) {
      grants.push({ kind: "edit", paths: entry.edit });
    } else if ("shell" in entry) {
      grants.push({ kind: "shell", prefix: entry.shell.trim().split(/\s+/) });
    } else if ("browser" in entry) {
      grants.push({ kind: "browser", tools: entry.browser });
    } else {
      const [server = "", tool] = entry.mcp.split("/");
      const known = mcpTools.get(server);
      if (tool === undefined || (mcpTools.has(server) && known === undefined)) {
        mcpTools.set(server, undefined);
      } else {
        mcpTools.set(server, [...(known ?? []), tool]);
      }
    }
  }
  for (const [server, tools] of mcpTools) {
    grants.push(tools === undefined ? { kind: "mcp", server } : { kind: "mcp", server, tools });
  }
  return grants;
}

/**
 * What is wrong with a grant, by the same checks the agents make before they start, so a routine
 * that could never run says so when it is loaded: an edit path outside the agent folder, or one
 * that holds another rule (Claude Code splits its allowed tools at commas), a shell prefix with
 * more than plain words, and server and tool names Claude Code can't tell apart.
 */
function grantProblems(grant: ToolGrant): string[] {
  const problems = (() => {
    switch (grant.kind) {
      case "edit":
        return grant.paths.map(checkEditPath);
      case "shell":
        return [checkShellPrefix(grant.prefix)];
      case "mcp":
        return [
          checkName("MCP server", grant.server),
          ...(grant.tools ?? []).map((tool) => checkName("MCP tool", tool)),
        ];
      case "browser":
        return (grant.tools ?? []).map((tool) => checkName("browser tool", tool));
      default:
        return [];
    }
  })();
  return problems.filter((problem) => problem !== undefined).map((problem) => `tools: ${problem}`);
}

function toTrigger(data: Frontmatter, errors: string[]): Trigger | undefined {
  const misplaced = (key: keyof Frontmatter, allowed: string) => {
    if (data[key] !== undefined) {
      errors.push(`"${key}" only applies to ${allowed} routines`);
    }
  };
  if (data.on !== "schedule") {
    misplaced("every", "schedule");
    misplaced("at", "schedule");
    misplaced("days", "schedule");
  }
  if (data.on !== "user_said") {
    misplaced("phrases", "user_said");
  }
  if (data.on !== "agent_notification") {
    misplaced("sources", "agent_notification");
  }

  switch (data.on) {
    case "person_entered":
    case "person_left":
      return { on: data.on };
    case "user_said":
      return { on: data.on, ...(data.phrases ? { phrases: data.phrases } : {}) };
    case "agent_notification":
      return { on: data.on, ...(data.sources ? { sources: data.sources } : {}) };
    case "schedule": {
      if ((data.every === undefined) === (data.at === undefined)) {
        errors.push('schedule routines need exactly one of "every" or "at"');
        return undefined;
      }
      if (data.every !== undefined) {
        if (data.days !== undefined) {
          errors.push('"days" only works together with "at"');
        }
        if (data.every < minEveryMs) {
          errors.push('"every" must be at least 1m');
        }
        return { on: "schedule", schedule: { every: data.every } };
      }
      const at = [...new Set(data.at)].sort();
      return {
        on: "schedule",
        schedule: data.days === undefined ? { at } : { at, days: data.days },
      };
    }
    default:
      return { on: "event", event: data.on };
  }
}

/** Parses and validates one routine file. `name` is the file name without `.md`. */
export function parseRoutine(name: string, text: string): RoutineResult {
  const errors: string[] = [];
  if (!routineNamePattern.test(name)) {
    errors.push("file name must be lowercase letters, digits and dashes, ending in .md");
  }
  const parts = splitFrontmatter(text);
  if (parts === undefined) {
    return { ok: false, errors: [...errors, "file must start with a --- frontmatter block"] };
  }

  let raw: unknown;
  try {
    raw = parseYaml(parts.yaml);
  } catch (error) {
    const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
    return { ok: false, errors: [...errors, `frontmatter is not valid YAML: ${message}`] };
  }
  const parsed = frontmatter.safeParse(raw ?? {});
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      // The key, as written: "days", not "days.0", which a single value never had.
      const key = issue.path.filter((part) => typeof part === "string").join(".");
      const where = key === "" ? "" : `${key}: `;
      errors.push(`${where}${issue.message}`);
    }
    return { ok: false, errors };
  }
  const data = parsed.data;

  const instructions = parts.body.trim();
  if (instructions === "") {
    errors.push("the routine needs instructions below the frontmatter");
  } else if (instructions.length > maxInstructionsLength) {
    errors.push(`instructions are longer than ${maxInstructionsLength} characters`);
  }
  const timeoutMs = data.timeout ?? defaultTimeoutMs;
  if (timeoutMs > maxTimeoutMs) {
    errors.push('"timeout" can be at most 15m');
  }
  if (data.attach_frame === true && (data.on === "schedule" || data.on === "agent_notification")) {
    errors.push(`attach_frame: true needs a device for ${data.on} routines; name one instead`);
  }

  const tools = toGrants(data.tools);
  errors.push(...tools.flatMap(grantProblems));

  const trigger = toTrigger(data, errors);
  if (errors.length > 0 || trigger === undefined) {
    return { ok: false, errors };
  }

  const routine: Routine = {
    name,
    trigger,
    instructions,
    tools,
    attachFrame:
      data.attach_frame === false
        ? false
        : data.attach_frame === true
          ? {}
          : { deviceId: data.attach_frame },
    cooldownMs: data.cooldown ?? 0,
    timeoutMs,
    enabled: data.enabled,
  };
  if (data.place !== undefined) {
    routine.place = data.place;
  }
  if (data.agent !== undefined) {
    routine.agent = data.agent;
  }
  if (data.greeting !== undefined) {
    routine.greeting = data.greeting;
  }
  if (data.model !== undefined) {
    routine.model = data.model;
  }
  if (data.max_turns !== undefined) {
    routine.maxTurns = data.max_turns;
  }
  return { ok: true, routine };
}

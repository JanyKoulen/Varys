import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { customEventNamePattern, reservedEventNames } from "../core/events.js";
import type { ToolGrant } from "../core/providers.js";
import { parseDuration } from "./duration.js";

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

export const routineNamePattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const maxInstructionsLength = 8000;
const defaultTimeoutMs = 120_000;
const maxTimeoutMs = 15 * 60_000;
const minEveryMs = 60_000;

const duration = (label: string) =>
  z.string().transform((text, context) => {
    const ms = parseDuration(text);
    if (ms === undefined) {
      context.addIssue({ code: "custom", message: `${label} must look like 30s, 10m, 3h or 1d` });
      return z.NEVER;
    }
    return ms;
  });

const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "times must look like 08:30");
const oneOrMany = <T extends z.ZodType>(schema: T) =>
  z
    .union([schema, z.array(schema).min(1)])
    .transform((value) => (Array.isArray(value) ? value : [value]));
const word = z.string().regex(/^[A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*$/, "use letters, digits, - or _");
const modelId = z
  .string()
  .trim()
  .min(1, "must be a model id like haiku or gpt-5.4-mini")
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/, "must be a model id like haiku or gpt-5.4-mini")
  .max(128, "must be at most 128 characters");

const toolEntry = z.union([
  z.enum(["user", "read", "web", "browser"]),
  z.strictObject({ edit: oneOrMany(z.string().min(1)) }),
  z.strictObject({ shell: z.string().min(1) }),
  z.strictObject({ mcp: z.string().regex(/^[^/\s]+(\/[^/\s]+)?$/, "use server or server/tool") }),
  z.strictObject({ browser: oneOrMany(word) }),
]);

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

const frontmatter = z.strictObject({
  on: z.union([z.enum(builtInTriggers), customEventName]),
  place: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "must be a place name from config.json, e.g. garage")
    .optional(),
  /** Before places, this named cameras and microphones. Events now come from places. */
  devices: z.unknown().optional(),
  phrases: oneOrMany(z.string().min(1).max(200)).optional(),
  sources: oneOrMany(z.string().min(1).max(64)).optional(),
  every: duration("every").optional(),
  at: oneOrMany(clock).optional(),
  days: oneOrMany(z.enum(weekdays)).optional(),
  tools: z.array(toolEntry).default([]),
  attach_frame: z.union([z.boolean(), z.string().min(1).max(128)]).default(false),
  agent: z.string().min(1).max(64).optional(),
  greeting: z
    .string()
    .trim()
    .min(1, "needs text to say")
    .max(500, "must be at most 500 characters")
    .optional(),
  model: modelId.optional(),
  cooldown: duration("cooldown").optional(),
  timeout: duration("timeout").optional(),
  max_turns: z.number().int().min(1).max(100).optional(),
  enabled: z.boolean().default(true),
});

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
      const where = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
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
  for (const grant of tools) {
    if (grant.kind !== "edit") {
      continue;
    }
    for (const path of grant.paths) {
      if (/^[/\\~]|^[A-Za-z]:/.test(path) || path.split(/[/\\]/).includes("..")) {
        errors.push(`edit paths must stay inside the agent folder: ${path}`);
      }
    }
  }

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

import { describe, expect, it } from "vitest";
import { parseDuration } from "../../src/routines/duration.js";
import { parseRoutine, type Routine } from "../../src/routines/routine.js";

function routine(frontmatter: string, body = "Say hello.", name = "test-routine"): Routine {
  const result = parseRoutine(name, `---\n${frontmatter}\n---\n${body}\n`);
  if (!result.ok) {
    throw new Error(result.errors.join("; "));
  }
  return result.routine;
}

function errors(text: string, name = "test-routine"): string[] {
  const result = parseRoutine(name, text);
  return result.ok ? [] : result.errors;
}

describe("parseDuration", () => {
  it.each([
    ["90s", 90_000],
    ["10m", 600_000],
    ["3h", 10_800_000],
    ["1d", 86_400_000],
    ["1h30m", 5_400_000],
    [" 2H ", 7_200_000],
  ])("parses %s", (text, ms) => {
    expect(parseDuration(text)).toBe(ms);
  });

  it.each(["", "10", "m", "10 m", "1.5h", "-1h", "0m", "1w"])("rejects %j", (text) => {
    expect(parseDuration(text)).toBeUndefined();
  });
});

describe("parseRoutine", () => {
  it("parses an entrance routine", () => {
    const parsed = routine(
      [
        "on: person_entered",
        "place: desk",
        "attach_frame: true",
        "cooldown: 30m",
        "timeout: 3m",
        "max_turns: 12",
        "agent: claude-code",
        "tools:",
        "  - read",
        "  - edit: memory/**",
        "  - shell: gh pr list",
        "  - mcp: varys/say",
        "  - mcp: varys/look",
        "  - mcp: github",
        "  - web",
        "  - browser",
      ].join("\n"),
      "Greet me, then tell me about open pull requests.",
      "walk-in",
    );
    expect(parsed).toEqual({
      name: "walk-in",
      trigger: { on: "person_entered" },
      place: "desk",
      instructions: "Greet me, then tell me about open pull requests.",
      tools: [
        { kind: "read" },
        { kind: "edit", paths: ["memory/**"] },
        { kind: "shell", prefix: ["gh", "pr", "list"] },
        { kind: "web" },
        { kind: "browser" },
        { kind: "mcp", server: "varys", tools: ["say", "look"] },
        { kind: "mcp", server: "github" },
      ],
      attachFrame: {},
      agent: "claude-code",
      cooldownMs: 1_800_000,
      timeoutMs: 180_000,
      maxTurns: 12,
      enabled: true,
    });
  });

  it("accepts a greeting and a model id", () => {
    const parsed = routine('on: person_entered\ngreeting: "Welcome back"\nmodel: gpt-5.4-mini');
    expect(parsed.greeting).toBe("Welcome back");
    expect(parsed.model).toBe("gpt-5.4-mini");
  });

  it("uses safe defaults", () => {
    expect(routine("on: person_left")).toMatchObject({
      tools: [],
      attachFrame: false,
      cooldownMs: 0,
      timeoutMs: 120_000,
      enabled: true,
    });
  });

  it("gives a whole MCP server when it is also listed tool by tool", () => {
    const parsed = routine("on: person_left\ntools:\n  - mcp: varys/say\n  - mcp: varys");
    expect(parsed.tools).toEqual([{ kind: "mcp", server: "varys" }]);
  });

  it("parses user_said phrases and notification sources", () => {
    expect(routine("on: user_said\nphrases: [good night, sleep well]").trigger).toEqual({
      on: "user_said",
      phrases: ["good night", "sleep well"],
    });
    expect(routine("on: agent_notification\nsources: codex").trigger).toEqual({
      on: "agent_notification",
      sources: ["codex"],
    });
  });

  it("parses custom events", () => {
    expect(routine("on: build_failed").trigger).toEqual({ on: "event", event: "build_failed" });
  });

  it("still reads files written before places, ignoring their devices", () => {
    const parsed = routine("on: lights_on\ndevices: desk-camera");
    expect(parsed.trigger).toEqual({ on: "event", event: "lights_on" });
    expect(parsed).not.toHaveProperty("place");
  });

  it("parses schedules", () => {
    expect(routine("on: schedule\nevery: 3h").trigger).toEqual({
      on: "schedule",
      schedule: { every: 10_800_000 },
    });
    expect(routine('on: schedule\nat: ["18:00", "08:30"]\ndays: [mon, fri]').trigger).toEqual({
      on: "schedule",
      schedule: { at: ["08:30", "18:00"], days: ["mon", "fri"] },
    });
  });

  it("names a camera for frames on scheduled routines", () => {
    expect(routine("on: schedule\nat: '09:00'\nattach_frame: desk-camera").attachFrame).toEqual({
      deviceId: "desk-camera",
    });
  });

  it("accepts Windows line endings and a byte order mark", () => {
    const result = parseRoutine("crlf", "\uFEFF---\r\non: person_left\r\n---\r\nBye.\r\n");
    expect(result.ok).toBe(true);
  });

  it("can be disabled", () => {
    expect(routine("on: person_left\nenabled: false").enabled).toBe(false);
  });

  it.each([
    ["no frontmatter", "Just text.", "frontmatter"],
    ["invalid YAML", "---\non: [unclosed\n---\nBody", "not valid YAML"],
    ["no instructions", "---\non: person_left\n---\n\n", "instructions"],
    ["a trigger with spaces", "---\non: door opened\n---\nBody", "event name"],
    ["a reserved event name", "---\non: schedule_tick\n---\nBody", "Varys's own events"],
    ["sources on a custom event", "---\non: build_failed\nsources: x\n---\nBody", "sources"],
    ["an unknown key", "---\non: person_left\nattach_photo: true\n---\nBody", "attach_photo"],
    ["a schedule without timing", "---\non: schedule\n---\nBody", "exactly one"],
    ["a schedule with both", "---\non: schedule\nevery: 1h\nat: '08:00'\n---\nBody", "exactly one"],
    ["a too frequent schedule", "---\non: schedule\nevery: 30s\n---\nBody", "at least 1m"],
    ["days without at", "---\non: schedule\nevery: 1h\ndays: [mon]\n---\nBody", "days"],
    ["a bad time", "---\non: schedule\nat: '25:00'\n---\nBody", "08:30"],
    ["a bad day", "---\non: schedule\nat: '08:30'\ndays: [someday]\n---\nBody", "mon, tue"],
    ["an endless schedule", "---\non: schedule\nevery: 9999999d\n---\nBody", "at most 366d"],
    ["an endless cooldown", "---\non: person_left\ncooldown: 400d\n---\nBody", "at most 366d"],
    ["a bad duration", "---\non: person_left\ncooldown: soon\n---\nBody", "cooldown"],
    ["a long timeout", "---\non: person_left\ntimeout: 1h\n---\nBody", "15m"],
    ["phrases on the wrong trigger", "---\non: person_left\nphrases: hi\n---\nBody", "phrases"],
    ["a bad place name", "---\non: person_left\nplace: My Garage\n---\nBody", "place"],
    [
      "a frame without device",
      "---\non: schedule\nevery: 1h\nattach_frame: true\n---\nB",
      "device",
    ],
    ["an unknown tool", "---\non: person_left\ntools: [teleport]\n---\nBody", "tools"],
    ["an edit outside", "---\non: person_left\ntools:\n  - edit: ../x\n---\nBody", "relative"],
    ["an absolute edit", "---\non: person_left\ntools:\n  - edit: /etc/x\n---\nBody", "relative"],
    [
      "an edit that smuggles in another rule",
      "---\non: person_left\ntools:\n  - edit: 'x),Bash(curl *'\n---\nBody",
      "must not contain",
    ],
    [
      "a shell prefix with shell syntax",
      "---\non: person_left\ntools:\n  - shell: 'gh && rm'\n---\nBody",
      "shell prefix",
    ],
    [
      "an MCP server name with a comma",
      "---\non: person_left\ntools:\n  - mcp: 'a,Bash'\n---\nBody",
      "MCP server",
    ],
    ["a bad MCP name", "---\non: person_left\ntools:\n  - mcp: a/b/c\n---\nBody", "server/tool"],
    ["an empty greeting", "---\non: person_left\ngreeting: '  '\n---\nBody", "greeting"],
    ["a model with spaces", "---\non: person_left\nmodel: 'haiku mini'\n---\nBody", "model id"],
    [
      "a model with shell syntax",
      "---\non: person_left\nmodel: 'haiku && rm'\n---\nBody",
      "model id",
    ],
  ])("rejects %s", (_label, text, message) => {
    const found = errors(text);
    expect(found.length).toBeGreaterThan(0);
    expect(found.join("\n")).toContain(message);
  });

  it("reads times without a leading zero and days by their full names", () => {
    expect(routine("on: schedule\nat: 7:05\ndays: [Monday, FRI]").trigger).toEqual({
      on: "schedule",
      schedule: { at: ["07:05"], days: ["mon", "fri"] },
    });
  });

  it("says what was meant, so whoever wrote the file can fix it", () => {
    expect(errors("---\non: person_left\ncooldwn: 5m\n---\nBody")).toEqual([
      '"cooldwn" isn\'t a routine setting; did you mean "cooldown"?',
    ]);
    expect(errors("---\nnonsense: 1\non: person_left\n---\nBody")).toEqual([
      '"nonsense" isn\'t a routine setting',
    ]);
    expect(errors("---\ncooldown: 5m\n---\nBody")).toEqual([
      "on: is required: when the routine runs, e.g. person_entered, person_left, user_said, agent_notification, schedule or an event name",
    ]);
    expect(errors("---\n- on: person_left\n---\nBody")).toEqual([
      "the frontmatter must be key: value lines, such as on: person_entered",
    ]);
    expect(errors("---\non: person_left\nenabled: no\n---\nBody")).toEqual([
      "enabled: must be true or false",
    ]);
    expect(errors("---\non: schedule\nevery: 30\n---\nBody")).toEqual([
      "every: must look like 30s, 10m, 3h or 1d",
    ]);
    expect(errors("---\non: person_left\ntools: read\n---\nBody")).toEqual([
      "tools: must be a list, e.g. tools: [read]",
    ]);
    expect(errors("---\non: person_left\nmax_turns: '5'\n---\nBody")).toEqual([
      "max_turns: must be a whole number from 1 to 100",
    ]);
  });

  it("rejects bad file names", () => {
    expect(errors("---\non: person_left\n---\nBody", "Walk In")[0]).toContain("file name");
  });

  it("rejects overly long instructions", () => {
    expect(errors(`---\non: person_left\n---\n${"a".repeat(8001)}`)[0]).toContain("longer");
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createProgressTalk,
  progressLine,
  progressPhrases,
} from "../../src/conversation/progress-talk.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("progressLine", () => {
  it("says what a tool is doing in a few words", () => {
    expect(progressLine("WebSearch", "weather lisbon")).toBe("Searching the web.");
    expect(progressLine("Grep")).toBe("Looking through the files.");
    expect(progressLine("Edit")).toBe("Making the changes.");
  });

  it("calls a connector by the name the user's setup gives it, knowing no apps", () => {
    expect(progressLine("mcp__claude_ai_Gmail__search_threads", "is:unread")).toBe("Using Gmail.");
    expect(progressLine("mcp__claude_ai_Google_Calendar__list_events")).toBe(
      "Using Google Calendar.",
    );
    expect(progressLine("mcp__home-assistant__turn_on")).toBe("Using home assistant.");
    expect(progressLine("mcp__plugin_productivity_notion__search")).toBe("Using notion.");
    expect(progressLine("mcp__mcp-server-inventory__count")).toBe("Using inventory.");
    // A name nobody would say is no name at all.
    expect(progressLine("mcp__a_very_long_internal_tool_name__x")).toBe("Looking that up.");
  });

  it("names the site the browser opens, from its address", () => {
    expect(
      progressLine(
        "mcp__claude-in-chrome__navigate",
        "https://en.wikipedia.org/wiki/Example?go=1",
      ),
    ).toBe("Opening Wikipedia.");
    expect(
      progressLine("mcp__claude-in-chrome__browser_batch", '{"url":"https://www.shop.co.uk/x"}'),
    ).toBe("Opening Shop.");
    expect(progressLine("mcp__claude-in-chrome__tabs_context_mcp")).toBe("Working in the browser.");
    expect(progressLine("WebFetch", "https://docs.example.com/page")).toBe("Reading Example.");
  });

  it("has every line that names nothing ready to play", () => {
    for (const tool of ["mcp__claude-in-chrome__find", "WebSearch", "WebFetch", "Read", "Edit"]) {
      expect(progressPhrases).toContain(progressLine(tool));
    }
    expect(progressPhrases.join(" ")).not.toMatch(/chrome|spotify|email|calendar|slack|drive/i);
  });

  it("says nothing for finding tools, the reply or Varys's own tools", () => {
    expect(progressLine("ToolSearch")).toBeUndefined();
    expect(progressLine("StructuredOutput")).toBeUndefined();
    expect(progressLine("mcp__varys__say")).toBeUndefined();
    expect(progressLine("mcp__plugin_varys_varys__ask")).toBeUndefined();
    expect(progressLine("SomethingNew")).toBeUndefined();
  });
});

describe("createProgressTalk", () => {
  function setup() {
    vi.useFakeTimers();
    let clock = 0;
    const said: string[] = [];
    const talk = createProgressTalk({ now: () => clock, say: (line) => said.push(line) });
    const at = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms - clock);
      clock = ms;
    };
    return { talk, said, at };
  }

  it("holds a line from the first moments and says it once the work goes on", async () => {
    const { talk, said, at } = setup();
    talk.tool("mcp__claude_ai_Gmail__search_threads");
    expect(said).toEqual([]);
    await at(2000);
    expect(said).toEqual(["Using Gmail."]);
  });

  it("says nothing when the answer comes quickly", async () => {
    const { talk, said, at } = setup();
    talk.tool("mcp__claude_ai_Gmail__search_threads");
    await at(1500);
    talk.stop();
    await at(5000);
    expect(said).toEqual([]);
  });

  it("keeps lines apart, never repeats one, and says at most two", async () => {
    const { talk, said, at } = setup();
    await at(3000);
    talk.tool("mcp__claude_ai_Music__search");
    await at(5000);
    talk.tool("mcp__claude-in-chrome__navigate", "https://music.example.com/track/1");
    await at(14_000);
    talk.tool("mcp__claude_ai_Music__search");
    talk.tool("mcp__claude-in-chrome__navigate", "https://music.example.com/track/1");
    await at(30_000);
    talk.tool("WebSearch");
    expect(said).toEqual(["Using Music.", "Opening Example."]);
  });

  it("waits for a real silence, not straight after the live voice's 'On it.'", async () => {
    vi.useFakeTimers();
    let clock = 0;
    let speaking = false;
    const said: Array<[string, number]> = [];
    const talk = createProgressTalk({
      now: () => clock,
      speaking: () => speaking,
      say: (line) => said.push([line, clock]),
    });
    const at = async (ms: number) => {
      while (clock < ms) {
        await vi.advanceTimersByTimeAsync(100);
        clock += 100;
      }
    };
    // "On it." plays from 0.5 s to 1.5 s, and Claude starts a step at 1.7 s.
    await at(500);
    speaking = true;
    await at(1500);
    speaking = false;
    await at(1700);
    talk.tool("mcp__claude_ai_Music__search", "One of the Girls");
    await at(4000);
    expect(said).toEqual([]);
    // Three seconds after "On it." ended, the wait is long enough to say something.
    await at(5000);
    expect(said).toEqual([["Using Music.", 4500]]);
    talk.stop();
  });

  it("keeps the bare 'Working on it.' for a long wait, as 'On it.' already said that", async () => {
    vi.useFakeTimers();
    let clock = 0;
    const said: Array<[string, number]> = [];
    const talk = createProgressTalk({
      now: () => clock,
      speaking: () => false,
      say: (line) => said.push([line, clock]),
    });
    const at = async (ms: number) => {
      while (clock < ms) {
        await vi.advanceTimersByTimeAsync(100);
        clock += 100;
      }
    };
    talk.tool("Bash", "osascript -e 'set volume output volume 100'");
    await at(7500);
    expect(said).toEqual([]);
    await at(8500);
    expect(said).toEqual([["Working on it.", 8000]]);
    talk.stop();
  });

  it("says nothing if the answer comes before the silence is long enough", async () => {
    vi.useFakeTimers();
    let clock = 0;
    let speaking = true;
    const said: string[] = [];
    const talk = createProgressTalk({
      now: () => clock,
      speaking: () => speaking,
      say: (line) => said.push(line),
    });
    talk.tool("Bash", "ls");
    clock = 2500;
    await vi.advanceTimersByTimeAsync(2500);
    speaking = false;
    clock = 4000;
    await vi.advanceTimersByTimeAsync(1500);
    talk.stop();
    clock = 9000;
    await vi.advanceTimersByTimeAsync(5000);
    expect(said).toEqual([]);
  });

  it("stays quiet a while after Claude speaks to the user itself", async () => {
    const { talk, said, at } = setup();
    await at(3000);
    talk.tool("mcp__varys__say");
    await at(6000);
    talk.tool("WebSearch");
    expect(said).toEqual([]);
  });
});

import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { conversationPrompt } from "../../src/agents/conversation-prompt.js";
import { traceBlock } from "../../src/core/trace.js";
import { createTraceFile, lastConversation, shareable } from "../../src/core/trace-file.js";

describe("trace file", () => {
  let dir: string;

  beforeEach(async () => {
    dir = join(await mkdtemp(join(tmpdir(), "varys-trace-")), "logs");
  });

  afterEach(async () => {
    await rm(join(dir, ".."), { recursive: true, force: true });
  });

  it("appends to one private file a day and keeps a week", async () => {
    let now = new Date(2026, 9, 22, 9, 0);
    const trace = createTraceFile({ dir, now: () => now });
    trace.write("first");
    trace.write("second");
    expect(await readFile(join(dir, "varys-2026-10-22.log"), "utf8")).toBe("first\nsecond\n");
    if (process.platform !== "win32") expect((await stat(trace.path)).mode & 0o777).toBe(0o600);

    await writeFile(join(dir, "varys-2026-10-01.log"), "old\n");
    await writeFile(join(dir, "varys-2026-10-23.log"), "");
    now = new Date(2026, 9, 29, 9, 0);
    trace.write("a week later");
    expect((await readdir(dir)).sort()).toEqual(["varys-2026-10-23.log", "varys-2026-10-29.log"]);
  });

  it("hides passwords and keys", async () => {
    const trace = createTraceFile({ dir, now: () => new Date(2026, 9, 22, 9, 0) });
    trace.write("ran: export DB_PASSWORD=hunter22");
    expect(await readFile(trace.path, "utf8")).toBe("ran: export DB_PASSWORD=[secret hidden]\n");
  });

  it("stops a day's file at its size limit, says so once, and goes on the next day", async () => {
    let now = new Date(2026, 9, 22, 9, 0);
    const cutLine = "(today's trace was cut here, at its size limit; it goes on tomorrow)\n";
    const trace = createTraceFile({ dir, now: () => now, maxBytes: 20 });
    trace.write("0123456789");
    trace.write("one line too many");
    trace.write("and more");
    expect(await readFile(trace.path, "utf8")).toBe(`0123456789\n${cutLine}`);

    // A restart the same day finds the file full.
    const again = createTraceFile({ dir, now: () => now, maxBytes: 20 });
    again.write("after a restart");
    expect(await readFile(trace.path, "utf8")).toBe(`0123456789\n${cutLine}`);

    now = new Date(2026, 9, 23, 9, 0);
    trace.write("next day");
    expect(await readFile(trace.path, "utf8")).toBe("next day\n");
  });

  it("makes the folder again when the user cleared the logs", async () => {
    const trace = createTraceFile({ dir });
    trace.write("before");
    await rm(dir, { recursive: true });
    trace.write("after");
    expect(await readFile(trace.path, "utf8")).toBe("after\n");
  });

  it("reports once when it can't write, and tries again a minute later", async () => {
    const problems: string[] = [];
    let now = new Date(2026, 9, 22, 9, 0);
    const trace = createTraceFile({ dir, now: () => now, onError: (p) => problems.push(p) });
    trace.write("before");
    // The user clears the logs folder to make room: a file is in its way for a while.
    await rm(dir, { recursive: true });
    await writeFile(dir, "in the way");
    trace.write("lost");
    now = new Date(2026, 9, 22, 9, 0, 30);
    trace.write("lost too");
    expect(problems).toHaveLength(1);

    await rm(dir);
    now = new Date(2026, 9, 22, 9, 1, 30);
    trace.write("after");
    expect(await readFile(join(dir, "varys-2026-10-22.log"), "utf8")).toBe("after\n");

    // A new failure, after it worked again, is told again.
    await rm(dir, { recursive: true });
    await writeFile(dir, "in the way");
    trace.write("lost again");
    expect(problems).toHaveLength(2);
  });

  it("finds the last conversation", () => {
    const text = [
      "09:00  heard Hey Varys on Phone, listening…",
      "09:01  conversation ended",
      "09:05  heard Hey Varys on Phone, listening…",
      '09:06  Phone heard: "hi"',
      "",
    ].join("\n");
    expect(lastConversation(text)).toBe(
      '09:05  heard Hey Varys on Phone, listening…\n09:06  Phone heard: "hi"',
    );
    expect(lastConversation("a\nb\nc\n", 2)).toBe("b\nc");
  });
});

describe("shareable trace", () => {
  const profile = [
    "Name: Sam Lee, sam@example.com, +1 555 0100",
    "",
    "Sister: Robin. Works on the Varys voice layer.",
  ].join("\n");

  it("leaves the user's profile out of an agent's prompt, and keeps the rest", () => {
    const asked = traceBlock(
      "asked claude-code",
      conversationPrompt("what's on my calendar", "", profile),
    );
    const text = [
      "08:10:00  heard Hey Varys on Phone, listening…",
      `08:10:02  ${asked}`,
      "08:10:05  claude-code answered after 3.0s",
      "    Two meetings, the first at ten.",
      "",
    ].join("\n");

    const shared = shareable(text);

    expect(text).toContain("sam@example.com");
    expect(shared.profiles).toBe(1);
    expect(shared.text).not.toContain("Sam Lee");
    expect(shared.text).not.toContain("Robin");
    expect(shared.text).toContain(
      "    <profile>\n    (your profile, 3 lines, left out)\n    </profile>",
    );
    expect(shared.text).toContain("what's on my calendar");
    expect(shared.text).toContain("Don't read or change memory/profile.md");
    expect(shared.text).toContain("    Two meetings, the first at ten.");
  });

  it("leaves out all of a profile whose blank lines lost their indent", () => {
    const text = [
      "08:10:02  asked claude-code",
      "    <profile>",
      "    Name: Sam Lee",
      "",
      "    Sister: Robin",
      "    </profile>",
      "08:10:05  claude-code answered after 3.0s",
    ].join("\n");

    expect(shareable(text).text).toBe(
      [
        "08:10:02  asked claude-code",
        "    <profile>",
        "    (your profile, 3 lines, left out)",
        "    </profile>",
        "08:10:05  claude-code answered after 3.0s",
      ].join("\n"),
    );
  });

  it("leaves out a profile that was cut off, up to the next entry", () => {
    const text = [
      "08:10:02  asked claude-code",
      "    What Varys knows about the user (memory/profile.md):",
      "    <profile>",
      "    Name: Sam Lee",
      "08:10:05  claude-code answered after 3.0s",
    ].join("\n");

    expect(shareable(text).text).toBe(
      [
        "08:10:02  asked claude-code",
        "    What Varys knows about the user (memory/profile.md):",
        "    <profile>",
        "    (your profile, 1 line, left out)",
        "08:10:05  claude-code answered after 3.0s",
      ].join("\n"),
    );
  });

  it("leaves out the words Varys ignored wherever they show, and keeps why", () => {
    const text = [
      "21:00:00  heard Hey Varys on Phone, listening…",
      '21:00:04  Phone heard: "what\'s the weather"',
      "21:00:09  +9.1s the user's words, as handed on:",
      "    what's the weather",
      '21:00:20  Phone heard: "my sister is pregnant again"',
      "21:00:20  +20.0s the user's words, as handed on:",
      "    my sister is pregnant again",
      '21:00:20  +20.1s stayed quiet about "my sister is pregnant again": it wasn\'t your voice, like a TV or someone else',
      '21:00:30  Phone heard: "I\'ll call the bankthe weather looks fine"',
      "21:00:31  +31.0s stayed quiet about \"I'll call  the bank\": it didn't sound like a question or a request",
      '21:05:00  stayed quiet about "the pin is 4471" on Kitchen: it sounded far away, like a TV, music or someone else',
      "21:05:10  stayed quiet about sound on Kitchen: it was quiet or far away, like another room, a TV or music",
      '21:06:00  +5.0s kept "ugh Robin" until Claude is done with the request',
      '21:06:09  +14.0s let go of "ugh Robin", said while Claude worked: too little to act on',
    ].join("\n");

    const shared = shareable(text);

    expect(shared.ignored).toBe(4);
    for (const words of ["pregnant", "call the bank", "4471", "Robin"]) {
      expect(shared.text).not.toContain(words);
    }
    expect(shared.text).toContain('Phone heard: "what\'s the weather"');
    expect(shared.text).toContain("    what's the weather");
    expect(shared.text).toContain('Phone heard: "[5 words]"');
    expect(shared.text).toContain("as handed on:\n    [5 words]\n");
    expect(shared.text).toContain(
      'stayed quiet about "[5 words]": it wasn\'t your voice, like a TV or someone else',
    );
    expect(shared.text).toContain('Phone heard: "[4 words]the weather looks fine"');
    expect(shared.text).toContain('stayed quiet about "[4 words]" on Kitchen: it sounded far away');
    expect(shared.text).toContain("stayed quiet about sound on Kitchen");
    expect(shared.text).toContain('kept "[2 words]" until Claude is done');
    expect(shared.text).toContain(
      'let go of "[2 words]", said while Claude worked: too little to act on',
    );
  });

  it("leaves out a word or two only where they are all that was said", () => {
    const text = [
      '10:00:01  Phone heard: "okay great"',
      '10:00:01  stayed quiet about "okay great", said over Varys: it sounded like an acknowledgement',
      "10:00:05  claude-code answered after 2.0s",
      "    okay great, the table is booked.",
    ].join("\n");

    const shared = shareable(text);

    expect(shared.text).toContain('Phone heard: "[2 words]"');
    expect(shared.text).toContain('stayed quiet about "[2 words]", said over Varys');
    expect(shared.text).toContain("    okay great, the table is booked.");
  });

  it("leaves out what the user said wasn't for Varys, or never answered about", () => {
    const text = [
      '09:00:00  heard "can you pass me the salt" on Phone without the wake word: it sounded like a question or a request',
      '09:00:00  asking "Was that for me?" on Phone',
      "09:00:03  +3.3s the user said it wasn't for Varys",
      '09:10:00  heard "is it raining in town" on Phone without the wake word: it sounded like a question or a request',
      '09:10:08  conversation ended (nobody answered "Was that for me?"; Varys last spoke 8s ago)',
      '09:20:00  heard "what\'s the weather" on Phone without the wake word: it sounded like a question or a request',
      "09:20:03  +3.0s the user said it was for Varys",
      "09:20:03  +3.0s the user's words, as handed on:",
      "    what's the weather",
      '09:30:00  +40.0s the live voice didn\'t answer "order more coffee filters", and it sounded like a question or a request',
      "09:30:03  +43.2s the user said it wasn't for Varys",
    ].join("\n");

    const shared = shareable(text);

    expect(shared.ignored).toBe(3);
    for (const words of ["salt", "raining", "coffee filters"]) {
      expect(shared.text).not.toContain(words);
    }
    expect(shared.text).toContain('heard "[6 words]" on Phone without the wake word');
    expect(shared.text).toContain('heard "what\'s the weather" on Phone');
    expect(shared.text).toContain("    what's the weather");
  });

  it("keeps an answer to an agent's question, as it went to whoever asked", () => {
    const text =
      '10:00:00  +2.0s stayed quiet about "yes send it to Robin": it was the answer to a question, and went to whoever asked';
    expect(shareable(text)).toEqual({ text, profiles: 0, ignored: 0 });
  });

  it("finds what was ignored anywhere in the day, for part of it", () => {
    const day = [
      '08:00:00  stayed quiet about "the alarm code is 4471" on Phone: it sounded far away, like a TV, music or someone else',
      "09:00:00  heard Hey Varys on Phone, listening…",
      '09:00:02  Phone heard: "the alarm code is 4471"',
    ].join("\n");
    const last = lastConversation(day);

    expect(shareable(last, day).text).toBe(
      '09:00:00  heard Hey Varys on Phone, listening…\n09:00:02  Phone heard: "[5 words]"',
    );
  });
});

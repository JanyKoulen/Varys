import { describe, expect, it } from "vitest";
import { createStoppedSteps, quietMs, retryWindowMs } from "../../src/chats/stopped-steps.js";

describe("stopped steps", () => {
  const setup = () => {
    let at = 1_000;
    const changes: boolean[] = [];
    const steps = createStoppedSteps({
      now: () => at,
      onWaiting: (waiting) => changes.push(waiting),
    });
    return { steps, changes, wait: (ms: number) => (at += ms) };
  };
  const send = {
    sessionId: "s1",
    toolName: "Bash",
    toolInput: { command: "osascript send.scpt", description: "Send the photo" },
  };

  it("lets the step the user allowed through once, in the same session only", () => {
    const { steps, changes } = setup();
    expect(steps.take(send)).toBe(false);
    steps.allow(send);
    expect(changes).toEqual([true]);
    expect(steps.take({ ...send, sessionId: "s2" })).toBe(false);
    expect(steps.take({ ...send, toolInput: { command: "osascript other.scpt" } })).toBe(false);
    expect(steps.take(send)).toBe(true);
    expect(changes).toEqual([true, false]);
    expect(steps.take(send)).toBe(false);
  });

  it("matches a command by what it runs, and other tools by their whole input", () => {
    const { steps } = setup();
    steps.allow(send);
    // Claude described it in other words when it tried again.
    expect(
      steps.take({
        ...send,
        toolInput: { description: "Text Contact One", command: send.toolInput.command },
      }),
    ).toBe(true);
    const mail = {
      sessionId: "s1",
      toolName: "mcp__mail__send",
      toolInput: { to: "contact-one@example.com", description: "Hi" },
    };
    steps.allow(mail);
    expect(
      steps.take({ ...mail, toolInput: { to: "contact-one@example.com", description: "Bye" } }),
    ).toBe(false);
    expect(steps.take(mail)).toBe(true);
  });

  it("forgets a yes whose retry never came", () => {
    const { steps, changes, wait } = setup();
    steps.allow(send);
    wait(retryWindowMs);
    expect(steps.waiting()).toBe(false);
    expect(changes).toEqual([true, false]);
    expect(steps.take(send)).toBe(false);
  });

  it("keeps quiet about a session after a no, until the user talks to it or a while passes", () => {
    const { steps, wait } = setup();
    steps.hush("s1");
    expect(steps.hushed("s1")).toBe(true);
    expect(steps.hushed("s2")).toBe(false);
    steps.unhush("s1");
    expect(steps.hushed("s1")).toBe(false);
    steps.hush("s1");
    wait(quietMs);
    expect(steps.hushed("s1")).toBe(false);
  });
});

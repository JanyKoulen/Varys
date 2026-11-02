/**
 * How fast Varys answered, from the timing lines in its traces: for the live voice's replies and
 * Claude's answers, how long after the user stopped talking each step came, as the middle value
 * and the slow end. It is how a change to speed is checked against real use.
 */

const timingLine = /timing of (.+?), from when the user stopped: (.+)$/;
const step = /^(.+?) \+(\d+(?:\.\d+)?)s$/;
/** Older traces: the conversation's own clock when the words were handed on, and Claude spoke. */
const handedOn = /\+(\d+(?:\.\d+)?)s the user's words, as handed on:/;
const firstWords = /\+(\d+(?:\.\d+)?)s Claude's first words/;

/** The order the steps of a reply happen in, for a readable table. */
const stepOrder = ["handed to Claude", "words", "sentence ready", "sound"];

/** Seconds for each step of each kind of reply, e.g. "Claude's answer" → "sound" → [2.1, 3.4]. */
export type Timings = Map<string, Map<string, number[]>>;

export function readTimings(text: string, timings: Timings = new Map()): Timings {
  const add = (who: string, name: string, seconds: number) => {
    const steps = timings.get(who) ?? new Map<string, number[]>();
    timings.set(who, steps);
    const values = steps.get(name) ?? [];
    steps.set(name, values);
    values.push(seconds);
  };
  let handedAt: number | undefined;
  for (const line of text.split("\n")) {
    const timing = timingLine.exec(line);
    if (timing !== null) {
      const who = timing[1] ?? "";
      for (const part of (timing[2] ?? "").split(", ")) {
        const parsed = step.exec(part.trim());
        if (parsed !== null) add(who, parsed[1] ?? "", Number(parsed[2]));
      }
      continue;
    }
    const handed = handedOn.exec(line);
    if (handed !== null) {
      handedAt = Number(handed[1]);
      continue;
    }
    const first = firstWords.exec(line);
    if (first !== null && handedAt !== undefined) {
      add("Claude's answer, from the hand-off", "words", Number(first[1]) - handedAt);
      handedAt = undefined;
    }
  }
  return timings;
}

function percentile(sorted: number[], share: number): number {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(share * sorted.length) - 1));
  return sorted[index] ?? 0;
}

/** One line per step: "  sound: middle 1.8s, slow end 3.2s (12 replies)". */
export function timingSummary(timings: Timings): string[] {
  const lines: string[] = [];
  for (const [who, steps] of timings) {
    lines.push(`${who.charAt(0).toUpperCase()}${who.slice(1)}:`);
    const names = [...steps.keys()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    for (const name of names) {
      const values = [...(steps.get(name) ?? [])].sort((a, b) => a - b);
      const count = values.length;
      lines.push(
        `  ${name}: middle ${percentile(values, 0.5).toFixed(1)}s, slow end ${percentile(values, 0.9).toFixed(1)}s (${count} ${count === 1 ? "reply" : "replies"})`,
      );
    }
  }
  return lines;
}

function rank(name: string): number {
  const index = stepOrder.indexOf(name);
  return index === -1 ? stepOrder.length : index;
}

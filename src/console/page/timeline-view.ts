import type { ActivityEntry, UsageDay } from "../protocol";
import { create } from "./dom";

const kindLabels = { heard: "Heard", seen: "Saw", done: "Done", said: "Said" } as const;
const agentLabels: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex" };

function copyButton(text: string): HTMLButtonElement {
  const button = create("button", { text: "Copy", className: "copy" });
  button.type = "button";
  button.addEventListener("click", () => {
    navigator.clipboard.writeText(text).then(
      () => {
        button.textContent = "Copied";
        setTimeout(() => {
          button.textContent = "Copy";
        }, 1500);
      },
      () => {
        button.textContent = "Select and copy";
      },
    );
  });
  return button;
}

function entryItem(entry: ActivityEntry): HTMLLIElement {
  const time = create("time", { text: new Date(entry.at).toLocaleTimeString() });
  time.dateTime = entry.at;
  const body = create("div", { className: "activity-body" }, create("span", { text: entry.text }));
  if (entry.resume !== undefined) {
    body.append(
      create(
        "div",
        { className: "resume" },
        create("code", { text: entry.resume }),
        copyButton(entry.resume),
      ),
    );
  }
  return create(
    "li",
    { className: entry.kind === undefined ? "activity" : `activity ${entry.kind}` },
    time,
    create("span", {
      text: entry.kind === undefined ? "" : kindLabels[entry.kind],
      className: "kind",
    }),
    body,
  );
}

/** Newest first, so what just happened is at the top. */
export function timelineItems(entries: ActivityEntry[]): HTMLLIElement[] {
  if (entries.length === 0) {
    return [create("li", { text: "Nothing has happened yet.", className: "empty" })];
  }
  return entries.slice().reverse().map(entryItem);
}

/** "12,345" up to ten thousand, then "12.3k" or "1.2M", so a row stays short. */
export function tokenCount(count: number): string {
  if (count < 10_000) return count.toLocaleString();
  if (count < 1_000_000) return `${(count / 1000).toFixed(1)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

function dayLabel(date: string, today: string): string {
  if (date === today) return "Today";
  const [year, month, day] = date.split("-").map(Number);
  return new Date(year ?? 0, (month ?? 1) - 1, day ?? 1).toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

function localToday(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** One row per agent per day, for the last week. */
export function usageRows(days: UsageDay[], today = localToday()): HTMLTableRowElement[] {
  const rows = days
    .slice(0, 7)
    .flatMap((day) =>
      day.agents.map((usage, index) =>
        create(
          "tr",
          {},
          create("td", { text: index === 0 ? dayLabel(day.date, today) : "" }),
          create("td", { text: agentLabels[usage.agent] ?? usage.agent }),
          create("td", { text: usage.runs.toLocaleString() }),
          create("td", { text: tokenCount(usage.inputTokens) }),
          create("td", { text: tokenCount(usage.cachedTokens) }),
          create("td", { text: tokenCount(usage.outputTokens) }),
        ),
      ),
    );
  if (rows.length > 0) return rows;
  const empty = create("td", { text: "No agent runs yet.", className: "empty" });
  empty.colSpan = 6;
  return [create("tr", {}, empty)];
}

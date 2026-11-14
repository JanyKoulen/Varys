// Times, folders and counts as the terminal view writes them.

/** "now", "4m", "3h" or "2d" since `at`. */
export function ago(now: number, at: number): string {
  const seconds = Math.max(0, (now - at) / 1000);
  if (seconds < 45) return "now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

export function clock(at: number, seconds = false): string {
  const date = new Date(at);
  const pad = (value: number) => String(value).padStart(2, "0");
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return seconds ? `${time}:${pad(date.getSeconds())}` : time;
}

export function dayClock(now: number, at: number): string {
  const day = new Date(at);
  if (day.toDateString() === new Date(now).toDateString()) return clock(at);
  return `${day.toLocaleDateString("en-GB", { weekday: "short" })} ${clock(at)}`;
}

export function shortFolder(folder: string | undefined, home: string | undefined): string {
  if (folder === undefined) return "";
  if (home !== undefined && home !== "" && (folder === home || folder.startsWith(`${home}/`))) {
    return `~${folder.slice(home.length)}`;
  }
  return folder;
}

/** "41k", "1.2M": tokens in a few characters. */
export function tokens(count: number): string {
  if (count < 1000) return String(count);
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

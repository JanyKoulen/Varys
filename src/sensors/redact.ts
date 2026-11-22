// Passwords and keys in a device's address stay out of Varys's log: a camera's
// rtsp://user:password@… or ?token=…, also when the address is an argument of a program.

/** Query parameters that cameras take a password or key in. */
const secretParameter = /pass|pwd|token|key|secret|auth|sig/i;

/** `text` with its %-escapes undone, or as it is when they don't make sense. */
export function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * Whatever in the address must stay out of the log: the password and keys, each as written
 * and as decoded, longest first. It reads the address as written rather than through `URL`,
 * which turns escapes it doesn't like into an error and hides how the address spelled them.
 */
function secretsOf(url: string): string[] {
  const secrets = new Set<string>();
  const add = (raw: string) => {
    const plain = decoded(raw.replaceAll("+", " "));
    for (const form of [raw, decoded(raw), plain, encodeURIComponent(plain)]) secrets.add(form);
  };
  // A password may hold an @ of its own: the user name and password end at the last one.
  const userInfo = /^[a-z][a-z0-9+.-]*:\/\/([^/?#\s]*)@/i.exec(url)?.[1];
  const colon = userInfo?.indexOf(":") ?? -1;
  if (userInfo !== undefined && colon >= 0) add(userInfo.slice(colon + 1));
  const query = (url.split("#")[0] ?? "").split("?").slice(1).join("?");
  for (const pair of query.split("&")) {
    const at = pair.indexOf("=");
    if (at > 0 && secretParameter.test(decoded(pair.slice(0, at)))) add(pair.slice(at + 1));
  }
  return [...secrets].filter((secret) => secret !== "").sort((a, b) => b.length - a.length);
}

/** A line for the log, with the address's user name, password and keys taken out. */
export function redact(text: string, url: string): string {
  let clean = text;
  for (const secret of secretsOf(url)) clean = clean.split(secret).join("***");
  return clean.replace(/\/\/[^/\s]*@/g, "//***@");
}

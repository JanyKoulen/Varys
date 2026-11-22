import { extname, isAbsolute, relative } from "node:path";

// Single underscores only: Claude Code joins MCP server and tool names with "__".
const namePattern = /^[A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*$/;
// Plain words only: no whitespace, quotes, globs or shell operators.
const prefixWordPattern = /^[A-Za-z0-9._/:=@+-]+$/;

export function checkName(kind: string, name: string): string | undefined {
  return namePattern.test(name) ? undefined : `invalid ${kind} name: ${JSON.stringify(name)}`;
}

/**
 * Edit globs must stay inside the agent's working folder, and be one path each: Claude Code
 * reads `--allowedTools` as a list split at commas, so "x),Bash(curl *" would allow a command.
 */
export function checkEditPath(path: string): string | undefined {
  if (/[(),]/.test(path)) {
    return `edit path must not contain "(", ")" or ",": ${path}`;
  }
  const invalid =
    path === "" ||
    isAbsolute(path) ||
    /^[A-Za-z]:/.test(path) ||
    path.startsWith("/") ||
    path.startsWith("~") ||
    path.includes("\\") ||
    path.split("/").includes("..");
  return invalid ? `edit path must be relative to the working folder: ${path}` : undefined;
}

export function checkShellPrefix(prefix: readonly string[]): string | undefined {
  if (prefix.length === 0) {
    return "shell grant needs a command prefix";
  }
  const bad = prefix.find((word) => !prefixWordPattern.test(word));
  return bad === undefined ? undefined : `unsupported word in shell prefix: ${JSON.stringify(bad)}`;
}

const imageExtensions = new Set([".jpg", ".jpeg", ".png"]);

export function checkImage(path: string, cwd: string): string | undefined {
  const inside = relative(cwd, path);
  if (!isAbsolute(path) || inside === "" || inside.startsWith("..") || isAbsolute(inside)) {
    return `image must be an absolute path inside the working folder: ${path}`;
  }
  if (!imageExtensions.has(extname(path).toLowerCase())) {
    return `image must be a JPEG or PNG file: ${path}`;
  }
  return undefined;
}

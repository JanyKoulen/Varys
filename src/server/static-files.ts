import { readFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { extname, join, resolve, sep } from "node:path";

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

/** The pages' content security policy; `connectTo` adds another origin they may fetch from. */
export function contentSecurityPolicy(connectTo?: string): string {
  return (
    "default-src 'self'; script-src 'self' blob:; style-src 'self' 'unsafe-inline'; " +
    `img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'${connectTo === undefined ? "" : ` ${connectTo}`}; ` +
    "frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
  );
}

export const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": contentSecurityPolicy(),
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy": "camera=(self), microphone=(self), screen-wake-lock=(self)",
  "Cache-Control": "no-store",
};

/** Resolves a URL path inside `root`, or undefined if it would escape it. */
export function resolveInside(root: string, urlPath: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return undefined;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return undefined;
  const relative = decoded.endsWith("/") ? `${decoded}index.html` : decoded;
  const base = resolve(root);
  const target = resolve(join(base, relative));
  return target.startsWith(base + sep) ? target : undefined;
}

export function sendText(response: ServerResponse, status: number, text: string): void {
  response.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
  response.end(text);
}

export async function serveFile(
  response: ServerResponse,
  root: string,
  urlPath: string,
  headOnly: boolean,
  /** Headers that replace the usual ones, such as a wider content security policy. */
  headers: Record<string, string> = {},
): Promise<void> {
  const path = resolveInside(root, urlPath);
  const contentType = path === undefined ? undefined : CONTENT_TYPES[extname(path)];
  if (path === undefined || contentType === undefined) {
    sendText(response, 404, "Not found");
    return;
  }
  let body: Buffer;
  try {
    body = await readFile(path);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "ENOENT" || code === "EISDIR") {
      sendText(response, 404, "Not found");
      return;
    }
    throw error;
  }
  response.writeHead(200, {
    ...SECURITY_HEADERS,
    ...headers,
    "Content-Type": contentType,
    "Content-Length": body.length,
  });
  response.end(headOnly ? undefined : body);
}

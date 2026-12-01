import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as plainRequest } from "node:http";
import { request } from "node:https";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { consoleProtocols } from "../../src/console/protocol.js";
import { type RunningServer, type StartOptions, startServer } from "../../src/server/start.js";

export interface TestServer {
  server: RunningServer;
  home: string;
  ca: string;
  /**
   * The certificate Varys signs itself for addresses its authority may not vouch for, such as a
   * container's; undefined when it has none.
   */
  outside: string | undefined;
  origin: string;
  /** The protocols the console page's sockets ask for, with the key from the console's link. */
  protocols: string[];
  cleanup(): Promise<void>;
}

export async function startTestServer(options: StartOptions = {}): Promise<TestServer> {
  const home = await mkdtemp(join(tmpdir(), "varys-home-"));
  const pagesDir = join(home, "pages");
  for (const page of ["console", "sensors"]) {
    await mkdir(join(pagesDir, page), { recursive: true });
    await writeFile(join(pagesDir, page, "index.html"), `<!doctype html><title>${page}</title>`);
  }
  const server = await startServer({
    home,
    pagesDir,
    port: 0,
    host: "127.0.0.1",
    addresses: [],
    log: () => {},
    // No test asks the real network for speakers.
    findCastDevices: async () => [],
    findOnvifCameras: async () => [],
    findDlnaDevices: async () => [],
    findWyomingSatellites: async () => [],
    ...options,
  });
  const ca = await readFile(join(home, "certs", "authority.crt"), "utf8");
  const outside = await readFile(join(home, "certs", "outside.crt"), "utf8").catch(() => undefined);
  return {
    server,
    home,
    ca,
    outside,
    origin: `https://localhost:${server.port}`,
    protocols: consoleProtocols(new URL(server.consoleUrl).searchParams.get("key") ?? ""),
    async cleanup() {
      await server.close();
      // A write the server started before closing can land while the folder is being removed.
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    },
  };
}

export interface Response {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export function httpsGet(
  url: string,
  options: { ca?: string; headers?: Record<string, string>; method?: string } = {},
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: options.method ?? "GET",
        headers: options.headers,
        ...(isIP(new URL(url).hostname) ? {} : { servername: new URL(url).hostname }),
        ...(options.ca === undefined ? { rejectUnauthorized: false } : { ca: options.ca }),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

export function httpGet(
  url: string,
  options: { headers?: Record<string, string> } = {},
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = plainRequest(url, { headers: options.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

/** Opens a WebSocket, resolving with it or rejecting with the HTTP status of a refused upgrade. */
export function openSocket(
  url: string,
  options: {
    ca?: string;
    origin?: string;
    headers?: Record<string, string>;
    protocols?: string[];
  } = {},
): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, options.protocols ?? [], {
      ...(options.origin === undefined ? {} : { origin: options.origin }),
      headers: options.headers,
      ...(options.ca === undefined ? { rejectUnauthorized: false } : { ca: options.ca }),
    });
    socket.once("open", () => resolve(socket));
    socket.once("unexpected-response", (_req, res) => {
      reject(new Error(`upgrade refused: ${res.statusCode}`));
      socket.terminate();
    });
    // Kept after open: a reset during teardown would otherwise be an unhandled error.
    socket.on("error", reject);
  });
}

/** Collects JSON messages from a socket so tests can wait for a specific one. */
export function messageQueue(socket: WebSocket) {
  const received: unknown[] = [];
  const waiters: Array<() => void> = [];
  socket.on("message", (data, isBinary) => {
    received.push(isBinary ? data : JSON.parse(String(data)));
    for (const waiter of waiters.splice(0)) waiter();
  });
  return {
    received,
    async next<T = Record<string, unknown>>(
      predicate: (message: unknown) => boolean = () => true,
      timeoutMs = 2000,
    ): Promise<T> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const index = received.findIndex(predicate);
        if (index !== -1) return received.splice(index, 1)[0] as T;
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error("timed out waiting for message");
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, remaining);
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    },
  };
}

export function ofType(type: string) {
  return (message: unknown) =>
    typeof message === "object" && message !== null && "type" in message && message.type === type;
}

export function closed(socket: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    if (socket.readyState === WebSocket.CLOSED) resolve({ code: 1006, reason: "" });
    socket.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
  });
}

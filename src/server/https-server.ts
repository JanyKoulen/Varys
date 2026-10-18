import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { type WebSocket, WebSocketServer } from "ws";
import { isLocalRequest, isSameOrigin } from "./access.js";
import type { TlsCredentials } from "./certificate.js";
import { SECURITY_HEADERS, sendText, serveFile } from "./static-files.js";

export interface SocketChannel {
  /** Only accept upgrades from a browser on this computer. */
  localOnly: boolean;
  maxPayload: number;
  accept(socket: WebSocket, request: IncomingMessage): void;
}

export interface HttpsServerOptions {
  credentials: TlsCredentials;
  /** Folder with one built page per subfolder (`console/`, `sensors/`). */
  pagesDir: string;
  channels: Record<string, SocketChannel>;
  log: (line: string) => void;
}

function requestPath(request: IncomingMessage): string | undefined {
  try {
    return new URL(request.url ?? "/", "https://varys.invalid").pathname;
  } catch {
    return undefined;
  }
}

function redirect(response: ServerResponse, location: string): void {
  response.writeHead(302, { ...SECURITY_HEADERS, Location: location });
  response.end();
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function isLocal(request: IncomingMessage): boolean {
  return isLocalRequest({
    remoteAddress: request.socket.remoteAddress,
    host: request.headers.host,
  });
}

async function handleRequest(
  options: HttpsServerOptions,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.setHeader("Allow", "GET, HEAD");
    sendText(response, 405, "Method not allowed");
    return;
  }
  const path = requestPath(request);
  if (path === undefined) {
    sendText(response, 400, "Bad request");
    return;
  }
  const local = isLocal(request);
  const headOnly = request.method === "HEAD";

  if (path === "/") {
    redirect(response, local ? "/console/" : "/sensor/");
    return;
  }
  if (path === "/console" || path.startsWith("/console/")) {
    // Not found rather than forbidden, so the network does not learn the console exists.
    if (!local) {
      sendText(response, 404, "Not found");
      return;
    }
    if (path === "/console") {
      redirect(response, "/console/");
      return;
    }
    await serveFile(response, join(options.pagesDir, "console"), path.slice(8), headOnly);
    return;
  }
  if (path === "/sensor") {
    redirect(response, "/sensor/");
    return;
  }
  if (path.startsWith("/sensor/")) {
    await serveFile(response, join(options.pagesDir, "sensors"), path.slice(7), headOnly);
    return;
  }
  sendText(response, 404, "Not found");
}

export interface HttpsServer {
  server: Server;
  /** Drops every open WebSocket; HTTP keep-alive connections are closed by the caller. */
  closeSockets(): void;
}

export function createHttpsServer(options: HttpsServerOptions): HttpsServer {
  const server = createServer({ cert: options.credentials.cert, key: options.credentials.key });

  server.on("request", (request, response) => {
    handleRequest(options, request, response).catch((error: unknown) => {
      options.log(`request failed: ${error instanceof Error ? error.message : String(error)}`);
      if (!response.headersSent) sendText(response, 500, "Internal error");
      else response.destroy();
    });
  });

  const upgraders = new Map<string, { channel: SocketChannel; wss: WebSocketServer }>();
  for (const [path, channel] of Object.entries(options.channels)) {
    upgraders.set(path, {
      channel,
      wss: new WebSocketServer({ noServer: true, maxPayload: channel.maxPayload }),
    });
  }

  server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = requestPath(request);
    const upgrader = path === undefined ? undefined : upgraders.get(path);
    if (upgrader === undefined) {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }
    if (!isSameOrigin(request.headers.origin, request.headers.host)) {
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }
    if (upgrader.channel.localOnly && !isLocal(request)) {
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }
    upgrader.wss.handleUpgrade(request, socket, head, (ws) => upgrader.channel.accept(ws, request));
  });

  // Phones that have not accepted the certificate yet abort the handshake; that is expected.
  server.on("tlsClientError", () => {});

  return {
    server,
    closeSockets() {
      for (const { wss } of upgraders.values()) {
        for (const client of wss.clients) client.terminate();
        wss.close();
      }
    },
  };
}

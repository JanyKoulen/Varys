import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createServer as createTlsServer } from "node:https";
import { createServer as createNetServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { type WebSocket, WebSocketServer } from "ws";
import { CONSOLE_PROTOCOL } from "../console/protocol.js";
import { defined } from "../core/defined.js";
import { errorMessage } from "../core/unknown.js";
import { hostnameOf, isLocalRequest, isSameOrigin, originOf } from "./access.js";
import {
  authorityCommonName,
  certificateDer,
  isLocalAddress,
  type TlsCredentials,
} from "./certificate.js";
import { carriesConsoleKey } from "./console-key.js";
import { unmappedAddress } from "./network.js";
import { contentSecurityPolicy, SECURITY_HEADERS, sendText, serveFile } from "./static-files.js";

// The HTTPS server itself: serves the phone and console pages and Varys's certificate authority,
// answers `/where` so a page can find the computer by name, and lets the sensor and console
// WebSockets in only from the origins and with the keys they need.

export interface SocketChannel {
  /** Only accept upgrades from the console page on this computer, which has its key. */
  localOnly: boolean;
  /**
   * Also accept devices that aren't browsers, such as a small board, which may send no Origin.
   * Browsers always send one, so a web page still can't open the socket from another site.
   */
  devices?: boolean;
  maxPayload: number;
  /** `fromConsole`: the socket comes from the console page on this computer, with its key. */
  accept(socket: WebSocket, request: IncomingMessage, fromConsole: boolean): void;
}

/** The server's certificate and key, and the authority that signed it, which devices trust. */
interface ServerCredentials extends TlsCredentials {
  authority?: string;
  /** With the same key, for connections to an address the authority may not vouch for. */
  outside?: string;
}

/**
 * Where a phone or computer downloads Varys's authority to trust it once. It is only a
 * certificate, nothing secret: a phone that installs it stops warning about Varys's pages.
 */
export const AUTHORITY_PATH = "/varys.crt";

/** Where the phone page asks for this computer's name on the local network (stable-name.ts). */
export const WHERE_PATH = "/where";

export interface HttpsServerOptions {
  credentials: ServerCredentials;
  /** Folder with one built page per subfolder (`console/`, `sensors/`). */
  pagesDir: string;
  channels: Record<string, SocketChannel>;
  /** The key in the console's link; the console and its sockets need it (console-key.ts). */
  consoleKey: string;
  log: (line: string) => void;
  /**
   * This computer's name on the local network, e.g. "anns-mac.local": the phone page moves there
   * when the phone reaches it by name with a certificate it trusts.
   */
  localName?: () => string | undefined;
  /**
   * The other ways to reach this computer, e.g. `https://anns-mac.local:*`: the phone page may
   * check them, to move there when its own way stops working.
   */
  pageOrigins?: () => readonly string[];
  /**
   * How often every socket is pinged. One that hasn't answered the last ping by the next is
   * dropped, so a phone that left the network stops holding its roles within two rounds.
   */
  heartbeatMs?: number;
}

const HEARTBEAT_MS = 20_000;

function requestUrl(request: IncomingMessage): URL | undefined {
  try {
    return new URL(request.url ?? "/", "https://varys.invalid");
  } catch {
    return undefined;
  }
}

function requestPath(request: IncomingMessage): string | undefined {
  return requestUrl(request)?.pathname;
}

/**
 * What a phone may fetch over plain HTTP: the phone page and Varys's certificate. The pairing
 * link opens the page there, so the phone shows the steps to trust the certificate before any
 * warning and checks that it trusts it, then moves to HTTPS (sensors/page/main.ts). Over plain
 * HTTP the page can't use the camera or microphone, and its sockets are refused.
 */
function startsPairing(path: string | undefined): boolean {
  return path === AUTHORITY_PATH || path?.startsWith("/sensor/") === true;
}

function redirect(response: ServerResponse, location: string): void {
  response.writeHead(302, { ...SECURITY_HEADERS, Location: location });
  response.end();
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  // The HTTP server stops handling the socket's errors once it hands over an upgrade. A client
  // that hangs up hard (macOS resets the connection) would otherwise crash Varys.
  socket.on("error", () => socket.destroy());
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function isLocal(request: IncomingMessage): boolean {
  return isLocalRequest(originOf(request));
}

/** The first byte of a TLS handshake; anything else on the port is plain HTTP. */
const TLS_HANDSHAKE = 0x16;

function sendAuthority(response: ServerResponse, authority: string, headOnly: boolean): void {
  const der = certificateDer(authority);
  response.writeHead(200, {
    ...SECURITY_HEADERS,
    // The type iOS and Android install a certificate authority from.
    "Content-Type": "application/x-x509-ca-cert",
    "Content-Disposition": 'attachment; filename="Varys.crt"',
    "Content-Length": der.length,
  });
  response.end(headOnly ? undefined : der);
}

async function handleRequest(
  options: HttpsServerOptions,
  credentials: () => ServerCredentials,
  request: IncomingMessage,
  response: ServerResponse,
  secure: boolean,
): Promise<void> {
  const local = isLocal(request);
  if (!secure && !local && !startsPairing(requestPath(request))) {
    // Plain HTTP is for this computer, which browsers trust for the camera and microphone without
    // a certificate, and for the start of pairing. Everything else is sent to HTTPS.
    const host = request.headers.host;
    if (hostnameOf(host) === undefined) {
      sendText(response, 400, "Bad request");
      return;
    }
    redirect(response, `https://${host}${request.url?.startsWith("/") ? request.url : "/"}`);
    return;
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.setHeader("Allow", "GET, HEAD");
    sendText(response, 405, "Method not allowed");
    return;
  }
  const url = requestUrl(request);
  const path = url?.pathname;
  if (url === undefined || path === undefined) {
    sendText(response, 400, "Bad request");
    return;
  }
  const headOnly = request.method === "HEAD";

  if (path === "/") {
    redirect(response, local ? "/console/" : "/sensor/");
    return;
  }
  if (path === WHERE_PATH) {
    // The page on the computer's address checks this on the computer's name, another origin:
    // a same-origin resource policy would block that check, so no phone could move to the name.
    // Nothing here is secret, and that check reads nothing back.
    response.writeHead(200, {
      ...SECURITY_HEADERS,
      "Content-Type": "application/json",
      "Cross-Origin-Resource-Policy": "cross-origin",
    });
    // The name the phone's Settings show for Varys's certificate, to turn it on by.
    const authority = credentials().authority;
    const where = defined({
      name: options.localName?.(),
      authority: authority === undefined ? undefined : authorityCommonName(authority),
    });
    response.end(headOnly ? undefined : JSON.stringify(where));
    return;
  }
  const { authority } = credentials();
  if (path === AUTHORITY_PATH && authority !== undefined) {
    sendAuthority(response, authority, headOnly);
    return;
  }
  if (path === "/console" || path.startsWith("/console/")) {
    // Not found rather than forbidden, so the network does not learn the console exists.
    if (!local) {
      sendText(response, 404, "Not found");
      return;
    }
    // The page is the same for everyone and holds nothing secret: it takes the key from its
    // link, and its sockets carry it (console-key.ts).
    if (path === "/console") {
      redirect(response, `/console/${url.search}`);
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
    // The phone page may check that it reaches this computer by name or another address too.
    const others = options.pageOrigins?.() ?? [];
    const byName: Record<string, string> =
      others.length === 0
        ? {}
        : { "Content-Security-Policy": contentSecurityPolicy(others.join(" ")) };
    await serveFile(response, join(options.pagesDir, "sensors"), path.slice(7), headOnly, byName);
    return;
  }
  sendText(response, 404, "Not found");
}

export interface HttpsServer {
  /**
   * Listens on one port for both HTTPS and plain HTTP: plain HTTP serves this computer, which
   * gets the console without a certificate warning, and sends everyone else to HTTPS.
   */
  server: Server;
  /** Drops every open WebSocket. */
  closeSockets(): void;
  /** Drops every open HTTP and HTTPS connection, keep-alive ones too. */
  closeAllConnections(): void;
  /** Serves a new certificate from the next connection on; open ones keep theirs. */
  setCredentials(credentials: ServerCredentials): void;
}

export function createHttpsServer(options: HttpsServerOptions): HttpsServer {
  const tls = createTlsServer({ cert: options.credentials.cert, key: options.credentials.key });
  // A connection to an address Varys's authority may not vouch for, such as a public one, gets
  // the certificate Varys signs itself instead.
  const outsideTls = createTlsServer({
    cert: options.credentials.outside ?? options.credentials.cert,
    key: options.credentials.key,
  });
  let credentials = options.credentials;
  const plain = createHttpServer();

  for (const [web, secure] of [
    [tls, true],
    [outsideTls, true],
    [plain, false],
  ] as const) {
    web.on("request", (request, response) => {
      handleRequest(options, () => credentials, request, response, secure).catch(
        (error: unknown) => {
          options.log(`request failed: ${errorMessage(error)}`);
          if (!response.headersSent) sendText(response, 500, "Internal error");
          else response.destroy();
        },
      );
    });
  }

  const upgraders = new Map<string, { channel: SocketChannel; wss: WebSocketServer }>();
  for (const [path, channel] of Object.entries(options.channels)) {
    upgraders.set(path, {
      channel,
      wss: new WebSocketServer({
        noServer: true,
        maxPayload: channel.maxPayload,
        // The console's sockets also list their key as a protocol; only Varys's own is answered,
        // so the key is never sent back.
        handleProtocols: (protocols) =>
          protocols.has(CONSOLE_PROTOCOL) ? CONSOLE_PROTOCOL : false,
      }),
    });
  }

  // Sockets that answered the last ping. A phone that walks out of Wi-Fi or sleeps sends no
  // close; without a ping its socket stays open, and its microphone in use, until TCP gives up.
  const answered = new WeakSet<WebSocket>();
  const heartbeat = setInterval(() => {
    for (const [path, { wss }] of upgraders) {
      for (const client of wss.clients) {
        if (answered.delete(client)) {
          client.ping();
        } else {
          options.log(`${path} socket stopped answering; dropped it`);
          client.terminate();
        }
      }
    }
  }, options.heartbeatMs ?? HEARTBEAT_MS);
  heartbeat.unref();

  const upgrade = (secure: boolean) => (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = requestPath(request);
    const upgrader = path === undefined ? undefined : upgraders.get(path);
    if (upgrader === undefined) {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }
    const scheme = secure ? "https" : "http";
    const device = request.headers.origin === undefined && secure && upgrader.channel.devices;
    if (!device && !isSameOrigin(request.headers.origin, request.headers.host, scheme)) {
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }
    const fromConsole = isLocal(request) && carriesConsoleKey(request, options.consoleKey);
    // Plain HTTP carries nothing but this computer's own pages.
    if ((upgrader.channel.localOnly && !fromConsole) || (!secure && !isLocal(request))) {
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }
    upgrader.wss.handleUpgrade(request, socket, head, (ws) => {
      // A frame the socket can't take (too large, broken text, a bad opcode) is an "error" event
      // before the socket closes itself. Unheard, Node would throw it and stop Varys, so anyone on
      // the network could stop it with one bad frame.
      ws.on("error", (error) => options.log(`${path} socket closed: ${error.message}`));
      answered.add(ws);
      ws.on("pong", () => answered.add(ws));
      upgrader.channel.accept(ws, request, fromConsole);
    });
  };
  tls.on("upgrade", upgrade(true));
  outsideTls.on("upgrade", upgrade(true));
  plain.on("upgrade", upgrade(false));

  // Phones that have not accepted the certificate yet abort the handshake; that is expected.
  tls.on("tlsClientError", () => {});
  outsideTls.on("tlsClientError", () => {});
  const secureServerFor = (socket: Socket) => {
    const address = unmappedAddress(socket.localAddress ?? "");
    return credentials.outside !== undefined && !isLocalAddress(address) ? outsideTls : tls;
  };

  const connections = new Set<Socket>();
  const server = createNetServer((socket) => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
    // A connection that never says anything holds nothing open for long.
    socket.setTimeout(30_000, () => socket.destroy());
    socket.once("error", () => socket.destroy());
    socket.once("data", (first: Buffer) => {
      socket.setTimeout(0);
      socket.pause();
      socket.unshift(first);
      (first[0] === TLS_HANDSHAKE ? secureServerFor(socket) : plain).emit("connection", socket);
      process.nextTick(() => socket.resume());
    });
  });

  return {
    server,
    closeSockets() {
      clearInterval(heartbeat);
      for (const { wss } of upgraders.values()) {
        for (const client of wss.clients) client.terminate();
        wss.close();
      }
    },
    closeAllConnections() {
      tls.closeAllConnections();
      outsideTls.closeAllConnections();
      plain.closeAllConnections();
      for (const socket of connections) socket.destroy();
    },
    setCredentials(next) {
      credentials = next;
      tls.setSecureContext({ cert: next.cert, key: next.key });
      if (next.outside !== undefined)
        outsideTls.setSecureContext({ cert: next.outside, key: next.key });
    },
  };
}

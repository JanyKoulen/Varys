import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import jpeg from "jpeg-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAddedDevices } from "../../src/sensors/device-kinds.js";
import { createSensorHub } from "../../src/sensors/hub.js";
import { createJpegSplitter } from "../../src/sensors/jpeg-stream.js";
import {
  cameraDeviceId,
  ffmpegArguments,
  ffmpegAudioArguments,
  type NetworkCamera,
  type NetworkCameraOptions,
  networkCameraKind,
  startNetworkCamera,
} from "../../src/sensors/network-camera.js";
import { redact } from "../../src/sensors/redact.js";

function picture(shade: number): Uint8Array {
  const width = 16;
  const height = 8;
  const data = Buffer.alloc(width * height * 4);
  for (let index = 0; index < data.length; index += 4) {
    data[index] = shade;
    data[index + 1] = (index / 4) % 256;
    data[index + 2] = 255 - shade;
    data[index + 3] = 255;
  }
  return new Uint8Array(jpeg.encode({ data, width, height }, 80).data);
}

/** A JPEG made by hand: a thumbnail inside, stuffed bytes and a restart marker in its data. */
function handMade(): Uint8Array {
  const thumbnail = [0xff, 0xd8, 0xff, 0xd9];
  const app1 = [0xff, 0xe1, 0x00, 2 + thumbnail.length, ...thumbnail];
  const sos = [0xff, 0xda, 0x00, 0x04, 0x01, 0x02];
  const scan = [0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56, 0xff, 0xff, 0xd9];
  return new Uint8Array([0xff, 0xd8, ...app1, ...sos, ...scan]);
}

/**
 * A picture of about `size` bytes, made by hand as encoding one that large takes most of a
 * second: its compressed data is random, with each 0xff followed by a stuffed 0 as an encoder's.
 */
function large(size: number): Uint8Array {
  const scan = randomBytes(size);
  for (let at = scan.indexOf(0xff); at >= 0; at = scan.indexOf(0xff, at + 2)) scan[at + 1] = 0;
  scan[size - 1] = 0;
  const sos = [0xff, 0xda, 0x00, 0x04, 0x01, 0x02];
  return join(new Uint8Array([0xff, 0xd8, ...sos]), scan, new Uint8Array([0xff, 0xd9]));
}

function join(...parts: Uint8Array[]): Uint8Array {
  return new Uint8Array(Buffer.concat(parts));
}

describe("cameraDeviceId", () => {
  it("makes a device id from the camera's name", () => {
    expect(cameraDeviceId("Front door")).toBe("camera-front-door");
    expect(cameraDeviceId("  Café 2 ")).toBe("camera-cafe-2");
    expect(cameraDeviceId("Küche")).toBe("camera-kuche");
    expect(cameraDeviceId("車庫")).toMatch(/^camera-[0-9a-f]{8}$/);
  });
});

describe("redact", () => {
  it("keeps the user name, password and keys in an address out of a line", () => {
    const url = "rtsp://admin:s3cr%40t@192.168.1.20:554/stream?token=abc123";
    const line = `${url.replace("%40", "@")}: 401 Unauthorized, tried rtsp://admin:s3cr%40t@x and abc123`;
    const clean = redact(line, url);
    expect(clean).not.toContain("s3cr");
    expect(clean).not.toContain("admin");
    expect(clean).not.toContain("abc123");
    expect(clean).toContain("401 Unauthorized");
  });

  it("keeps out a password with an @ of its own", () => {
    const url = "http://admin:p@ss@cam.local/snap.jpg";
    const clean = redact(`could not open ${url}`, url);
    expect(clean).toBe("could not open http://***@cam.local/snap.jpg");
  });

  it("keeps out keys whatever their escapes: broken ones, + for a space, or %20", () => {
    const broken = "http://admin:p%zz@cam.local/snap.jpg?key=abc123";
    expect(redact(`failed: ${broken}`, broken)).toBe(
      "failed: http://***@cam.local/snap.jpg?key=***",
    );
    const spaced = "http://cam.local/snap.jpg?api_key=a+b%20c&size=large";
    expect(redact(`failed: ${spaced} (a b c)`, spaced)).toBe(
      "failed: http://cam.local/snap.jpg?api_key=***&size=large (***)",
    );
  });
});

describe("createJpegSplitter", () => {
  it("cuts a stream into whole pictures, whatever the chunks and whatever is between them", () => {
    const pictures = [picture(10), handMade(), picture(200)];
    const stream = join(
      new TextEncoder().encode("--frame\r\nContent-Type: image/jpeg\r\n\r\n"),
      pictures[0] as Uint8Array,
      new TextEncoder().encode("\r\n--frame\r\n\r\n"),
      pictures[1] as Uint8Array,
      new Uint8Array([0xff, 0x00, 0x12]),
      pictures[2] as Uint8Array,
    );
    for (const size of [1, 2, 3, 7, 64, stream.length]) {
      const found: Uint8Array[] = [];
      const split = createJpegSplitter((jpeg) => found.push(jpeg));
      for (let offset = 0; offset < stream.length; offset += size) {
        split(stream.subarray(offset, offset + size));
      }
      expect(found.map((jpeg) => Buffer.from(jpeg).toString("hex"))).toEqual(
        pictures.map((jpeg) => Buffer.from(jpeg).toString("hex")),
      );
    }
  });

  it("cuts large pictures that come in many small chunks, and keeps each whole", () => {
    // A 4K camera's pictures, a few megabytes each, in the network's small pieces.
    const pictures = [large(3_000_000), large(3_000_000), large(3_000_000)];
    const stream = join(...pictures);
    const found: Uint8Array[] = [];
    const split = createJpegSplitter((jpeg) => found.push(jpeg));
    for (let offset = 0; offset < stream.length; offset += 1460) {
      split(stream.subarray(offset, offset + 1460));
    }
    expect(found.map((jpeg) => createHash("sha256").update(jpeg).digest("hex"))).toEqual(
      pictures.map((jpeg) => createHash("sha256").update(jpeg).digest("hex")),
    );
  });

  it("skips a broken picture and finds the next one", () => {
    const found: Uint8Array[] = [];
    const split = createJpegSplitter((jpeg) => found.push(jpeg));
    const good = picture(50);
    split(join(new Uint8Array([0xff, 0xd8, 0x12, 0x34]), good));
    expect(found).toEqual([good]);
  });
});

describe("ffmpegArguments", () => {
  it("reads rtsp over tcp, a USB camera with v4l2, and writes JPEGs at the rate asked", () => {
    const rtsp = ffmpegArguments("rtsp://cam/stream", 2);
    expect(rtsp.slice(rtsp.indexOf("-i") - 2, rtsp.indexOf("-i") + 2)).toEqual([
      "-rtsp_transport",
      "tcp",
      "-i",
      "rtsp://cam/stream",
    ]);
    expect(ffmpegArguments("/dev/video0", 1)).toEqual(
      expect.arrayContaining(["-f", "v4l2", "-i", "/dev/video0"]),
    );
    expect(rtsp).toContain("fps=2,scale='min(1280,iw)':-2");
    expect(rtsp.at(-1)).toBe("-");
  });

  it("sends an http address's headers, and reads a microphone as raw 16 kHz audio", () => {
    const http = ffmpegArguments("http://ha:8123/api/camera_proxy/camera.door", 2, {
      Authorization: "Bearer abc",
    });
    expect(http.slice(http.indexOf("-headers"), http.indexOf("-headers") + 4)).toEqual([
      "-headers",
      "Authorization: Bearer abc\r\n",
      "-i",
      "http://ha:8123/api/camera_proxy/camera.door",
    ]);
    expect(ffmpegArguments("rtsp://cam/1", 2, { Authorization: "x" })).not.toContain("-headers");
    const audio = ffmpegAudioArguments("rtsp://cam/1");
    expect(audio).toContain("rtsp://cam/1");
    expect(audio.slice(-8)).toEqual(["-vn", "-ac", "1", "-ar", "16000", "-f", "s16le", "-"]);
  });
});

type Handler = (request: IncomingMessage, response: ServerResponse) => void;

async function serve(handler: Handler): Promise<{ server: Server; url: string }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const servers: Server[] = [];
const cameras: NetworkCamera[] = [];

afterEach(async () => {
  for (const camera of cameras.splice(0)) camera.close();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

function watch(
  url: string,
  framesPerSecond: number,
  extra: Partial<NetworkCameraOptions> = {},
): { pictures: Uint8Array[]; live: boolean[]; lines: string[] } {
  const seen = { pictures: [] as Uint8Array[], live: [] as boolean[], lines: [] as string[] };
  cameras.push(
    startNetworkCamera(
      { name: "Front door", url, framesPerSecond },
      {
        onPicture: (jpeg) => seen.pictures.push(jpeg),
        onLive: (live) => seen.live.push(live),
        log: (line) => seen.lines.push(line),
        retryMs: 20,
        maxRetryMs: 40,
        ...extra,
      },
    ),
  );
  return seen;
}

function md5(text: string): string {
  return createHash("md5").update(text).digest("hex");
}

/** Answers like a camera that wants Digest: the response must match its password. */
function digestAccepted(request: IncomingMessage, password: string): boolean {
  const header = request.headers.authorization ?? "";
  if (!header.startsWith("Digest ")) return false;
  const fields = new Map<string, string>();
  for (const match of header.matchAll(/(\w+)=(?:"([^"]*)"|([^\s,]+))/g)) {
    fields.set(match[1] ?? "", match[2] ?? match[3] ?? "");
  }
  const known = md5(`${fields.get("username")}:cam:${password}`);
  const asked = md5(`GET:${fields.get("uri")}`);
  const expected = md5(
    `${known}:n0nce:${fields.get("nc")}:${fields.get("cnonce")}:${fields.get("qop")}:${asked}`,
  );
  return fields.get("response") === expected && fields.get("uri") === request.url;
}

describe("startNetworkCamera over http", () => {
  it("takes a camera's picture again and again, answering its Digest login", async () => {
    let shade = 0;
    const { server, url } = await serve((request, response) => {
      if (!digestAccepted(request, "s3cret")) {
        response.writeHead(401, {
          "www-authenticate": 'Digest realm="cam", nonce="n0nce", qop="auth", algorithm=MD5',
        });
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "image/jpeg" });
      shade += 20;
      response.end(picture(shade));
    });
    servers.push(server);
    const seen = watch(`${url.replace("//", "//admin:s3cret@")}/snapshot.jpg?channel=1`, 20);
    await vi.waitFor(() => expect(seen.pictures.length).toBeGreaterThanOrEqual(3));
    expect(seen.live).toEqual([true]);
    expect(seen.lines).toEqual(["Front door: camera on"]);
    expect(new Set(seen.pictures.map((jpeg) => Buffer.from(jpeg).toString("hex"))).size).toBe(
      seen.pictures.length,
    );
  });

  it("says once when its pictures are larger than Varys can look at", async () => {
    // Only the frame header matters here: 7680 × 2160, a panoramic outdoor camera's snapshot.
    const big = new Uint8Array([
      0xff,
      0xd8,
      0xff,
      0xc0,
      0x00,
      0x11,
      0x08,
      0x08,
      0x70,
      0x1e,
      0x00,
      0x03,
      ...new Array(9).fill(0),
      0xff,
      0xd9,
    ]);
    const { server, url } = await serve((_request, response) => {
      response.writeHead(200, { "content-type": "image/jpeg" });
      response.end(big);
    });
    servers.push(server);
    const seen = watch(url, 20);
    await vi.waitFor(() => expect(seen.pictures.length).toBeGreaterThan(2));
    const told = seen.lines.filter((line) => line.includes("megapixels"));
    expect(told).toEqual([
      "Front door: its pictures are 7680 × 2160 (16.6 megapixels), more than the 12 Varys can look at; set the camera to send smaller ones, or give Varys its RTSP stream, which ffmpeg makes smaller",
    ]);
  });

  it("says once when the picture is lost, and when it is back", async () => {
    let up = true;
    const { server, url } = await serve((_request, response) => {
      if (!up) {
        response.writeHead(503, "Service Unavailable");
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "image/jpeg" });
      response.end(picture(90));
    });
    servers.push(server);
    const seen = watch(`${url}/snap`, 20);
    await vi.waitFor(() => expect(seen.live).toEqual([true]));
    up = false;
    await vi.waitFor(() => expect(seen.live).toEqual([true, false]));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(seen.lines).toEqual([
      "Front door: camera on",
      "Front door: lost the picture (it answered 503 Service Unavailable); trying again",
    ]);
    up = true;
    await vi.waitFor(() => expect(seen.live).toEqual([true, false, true]));
    expect(seen.lines.at(-1)).toBe("Front door: the picture is back");
  });

  it("gives up on a picture larger than any camera's, rather than holding it all", async () => {
    let asked = 0;
    const { server, url } = await serve((_request, response) => {
      asked += 1;
      response.writeHead(200, { "content-type": "image/jpeg" });
      // A small picture first, then one far too large, as from something that isn't a camera.
      if (asked === 1) {
        response.end(picture(40));
        return;
      }
      response.write(Buffer.from([0xff, 0xd8]));
      const chunk = Buffer.alloc(1_000_000);
      let sent = 0;
      const more = () => {
        while (sent < 20 && !response.destroyed) {
          sent += 1;
          if (!response.write(chunk)) {
            response.once("drain", more);
            return;
          }
        }
        response.end();
      };
      more();
    });
    servers.push(server);
    const seen = watch(`${url}/snap`, 20);
    await vi.waitFor(() => expect(seen.live).toEqual([true, false]));
    expect(seen.lines[1]).toBe(
      "Front door: lost the picture (its picture is larger than 8 MB); trying again",
    );
  });

  it("says when the password is wrong, without saying the password", async () => {
    const { server, url } = await serve((request, response) => {
      const ok = request.headers.authorization === `Basic ${btoa("admin:right")}`;
      response.writeHead(ok ? 200 : 401, { "www-authenticate": 'Basic realm="cam"' });
      response.end();
    });
    servers.push(server);
    const seen = watch(`${url.replace("//", "//admin:wrong@")}/snap`, 2);
    await vi.waitFor(() => expect(seen.lines).toHaveLength(1));
    expect(seen.lines[0]).toBe(
      "Front door: no picture (it didn't accept the user name and password); trying again",
    );
    expect(seen.pictures).toEqual([]);
  });

  it("sends its headers, such as Home Assistant's token, and keeps them out of the log", async () => {
    const token = "Bearer eyJhbGciOiJIUzI1NiJ9.secret";
    let accepted = token;
    const { server, url } = await serve((request, response) => {
      const ok = request.headers.authorization === accepted;
      response.writeHead(ok ? 200 : 401, { "content-type": "image/jpeg" });
      response.end(ok ? picture(4) : undefined);
    });
    servers.push(server);
    const seen = { pictures: [] as Uint8Array[], lines: [] as string[] };
    const options = {
      onPicture: (jpeg: Uint8Array) => seen.pictures.push(jpeg),
      onLive: () => {},
      log: (line: string) => seen.lines.push(line),
      retryMs: 20,
    };
    const settings = { name: "Door", url: `${url}/api/camera_proxy/camera.door` };
    cameras.push(startNetworkCamera({ ...settings, headers: { Authorization: token } }, options));
    await vi.waitFor(() => expect(seen.pictures.length).toBeGreaterThan(0));
    cameras.pop()?.close();
    accepted = "something else";
    cameras.push(startNetworkCamera({ ...settings, headers: { Authorization: token } }, options));
    await vi.waitFor(() =>
      expect(seen.lines.some((line) => line.includes("no picture"))).toBe(true),
    );
    expect(seen.lines.at(-1)).toBe(
      "Door: no picture (it didn't accept the login in its headers); trying again",
    );
  });

  it("reads an MJPEG stream, no more often than asked", async () => {
    const { server, url } = await serve((_request, response) => {
      response.writeHead(200, { "content-type": "multipart/x-mixed-replace; boundary=frame" });
      let shade = 0;
      const timer = setInterval(() => {
        shade = (shade + 5) % 256;
        const jpeg = picture(shade);
        response.write(
          `--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`,
        );
        response.write(jpeg);
        response.write("\r\n");
      }, 10);
      response.on("close", () => clearInterval(timer));
    });
    servers.push(server);
    const seen = watch(`${url}/video.mjpg`, 20);
    await vi.waitFor(() => expect(seen.pictures.length).toBeGreaterThan(0));
    const before = seen.pictures.length;
    await new Promise((resolve) => setTimeout(resolve, 300));
    // About 30 more pictures were sent; at 20 a second, about 6 of them are kept.
    const kept = seen.pictures.length - before;
    expect(kept).toBeGreaterThanOrEqual(3);
    expect(kept).toBeLessThanOrEqual(9);
    expect(seen.live).toEqual([true]);
  });

  it("reads pictures and streams from a camera that doesn't say what it sends", async () => {
    const { server, url } = await serve((request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      if (request.url === "/snap") {
        response.end(picture(60));
        return;
      }
      response.write("\r\n--myboundary\r\nContent-Type: image/jpeg\r\n\r\n");
      response.write(picture(61));
      response.write("\r\n--myboundary\r\n\r\n");
      response.write(picture(62));
    });
    servers.push(server);
    const snapshots = watch(`${url}/snap`, 20);
    const stream = watch(`${url}/stream`, 20);
    await vi.waitFor(() => expect(snapshots.pictures.length).toBeGreaterThanOrEqual(2));
    await vi.waitFor(() => expect(stream.pictures).toHaveLength(1));
    expect(Buffer.from(stream.pictures[0] as Uint8Array).equals(picture(61))).toBe(true);
  });

  it("keeps reading over http when a camera that sent pictures answers a page once", async () => {
    // While it starts up, it answers its page to the next picture and to the next try.
    let pages = 0;
    const { server, url } = await serve((_request, response) => {
      if (pages > 0) {
        pages -= 1;
        response.writeHead(200, { "content-type": "text/html" });
        response.end("<html>Starting…</html>");
        return;
      }
      response.writeHead(200, { "content-type": "image/jpeg" });
      response.end(picture(40));
    });
    servers.push(server);
    const { spawn, calls } = fakeFfmpeg(() => {});
    const seen = watch(`${url}/snap`, 20, { spawn });
    await vi.waitFor(() => expect(seen.live).toEqual([true]));
    pages = 2;
    await vi.waitFor(() => expect(seen.live).toEqual([true, false, true]));
    expect(seen.lines).toEqual([
      "Front door: camera on",
      "Front door: lost the picture (its picture isn't a JPEG); trying again",
      "Front door: the picture is back",
    ]);
    expect(calls).toEqual([]);
  });

  it("starts a stream over when it stalls", async () => {
    let requests = 0;
    const { server, url } = await serve((_request, response) => {
      requests += 1;
      response.writeHead(200, { "content-type": "multipart/x-mixed-replace; boundary=frame" });
      response.write("--frame\r\n\r\n");
      response.write(picture(30));
      // Then nothing more, with the connection left open.
    });
    servers.push(server);
    const seen = watch(`${url}/video.mjpg`, 10, { stallMs: 100 });
    // On a busy machine the first picture can itself take longer than the stall time, so this
    // waits for the stall after a picture rather than counting lines.
    await vi.waitFor(() =>
      expect(seen.lines).toContain(
        "Front door: lost the picture (nothing for 0 seconds); trying again",
      ),
    );
    await vi.waitFor(() => expect(requests).toBeGreaterThanOrEqual(2));
  });
});

/**
 * A stand-in for ffmpeg: writes the pictures it is given, then stays running or exits. A
 * stubborn one ignores being asked to stop, as ffmpeg waiting on a quiet camera can.
 */
function fakeFfmpeg(script: (child: FakeChild) => void, options: { stubborn?: boolean } = {}) {
  const calls: { command: string; args: string[] }[] = [];
  const spawn = ((command: string, args: string[]) => {
    calls.push({ command, args });
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      killed: false,
      signals: [] as string[],
      exitCode: null,
      signalCode: null as string | null,
      kill(signal = "SIGTERM") {
        child.signals.push(signal);
        if (options.stubborn === true && signal !== "SIGKILL") return true;
        child.killed = true;
        child.signalCode = signal;
        setImmediate(() => child.emit("close", null));
        return true;
      },
    });
    setImmediate(() => script(child));
    return child;
  }) as unknown as NonNullable<NetworkCameraOptions["spawn"]>;
  return { spawn, calls };
}

type FakeChild = EventEmitter & {
  stdout: PassThrough;
  stderr: PassThrough;
  killed: boolean;
  signals: string[];
};

describe("startNetworkCamera with ffmpeg", () => {
  it("reads an rtsp camera through ffmpeg", async () => {
    const { spawn, calls } = fakeFfmpeg((child) => {
      child.stdout.write(join(picture(1), picture(2)));
    });
    const seen = watch("rtsp://admin:pw@cam/stream", 5, { spawn });
    // ffmpeg already sends only as many as asked for, so none are dropped.
    await vi.waitFor(() => expect(seen.pictures).toHaveLength(2));
    expect(calls[0]?.command).toBe("ffmpeg");
    expect(calls[0]?.args).toContain("rtsp://admin:pw@cam/stream");
    expect(seen.live).toEqual([true]);
  });

  it("says what ffmpeg said when it stops, without the password", async () => {
    const { spawn } = fakeFfmpeg((child) => {
      child.stderr.write("rtsp://admin:hunter22@cam/stream: 401 Unauthorized\n");
      child.emit("close", 1);
    });
    const seen = watch("rtsp://admin:hunter22@cam/stream", 5, { spawn });
    await vi.waitFor(() => expect(seen.lines).toHaveLength(1));
    expect(seen.lines[0]).toBe(
      "Front door: no picture (rtsp://***@cam/stream: 401 Unauthorized); trying again",
    );
  });

  it("says once that ffmpeg is needed, and stops trying", async () => {
    const { spawn, calls } = fakeFfmpeg((child) => {
      child.emit("error", Object.assign(new Error("spawn ffmpeg ENOENT"), { code: "ENOENT" }));
    });
    const seen = watch("/dev/video0", 5, { spawn });
    await vi.waitFor(() => expect(seen.lines).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(seen.lines[0]).toBe(
      "Front door: Varys reads this camera with ffmpeg, which isn't installed; install it and start Varys again",
    );
    expect(calls).toHaveLength(1);
  });

  it("hands an http address that isn't pictures to ffmpeg", async () => {
    const { server, url } = await serve((_request, response) => {
      response.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
      response.end("#EXTM3U\n");
    });
    servers.push(server);
    const { spawn, calls } = fakeFfmpeg((child) => child.stdout.write(picture(7)));
    const seen = watch(`${url}/live.m3u8`, 5, { spawn });
    await vi.waitFor(() => expect(seen.pictures).toHaveLength(1));
    expect(calls[0]?.args).toContain(`${url}/live.m3u8`);
  });

  it("stops ffmpeg when closed", async () => {
    let running: FakeChild | undefined;
    const { spawn } = fakeFfmpeg((child) => {
      running = child;
      child.stdout.write(picture(3));
    });
    const seen = watch("rtsp://cam/stream", 5, { spawn });
    await vi.waitFor(() => expect(seen.pictures).toHaveLength(1));
    cameras.pop()?.close();
    expect(running?.killed).toBe(true);
  });

  it("stops for good an ffmpeg that won't stop when asked", async () => {
    let running: FakeChild | undefined;
    const { spawn } = fakeFfmpeg(
      (child) => {
        running = child;
        child.stdout.write(picture(3));
      },
      { stubborn: true },
    );
    const seen = watch("rtsp://cam/stream", 5, { spawn });
    await vi.waitFor(() => expect(seen.pictures).toHaveLength(1));
    vi.useFakeTimers();
    try {
      cameras.pop()?.close();
      expect(running?.signals).toEqual(["SIGTERM"]);
      vi.advanceTimersByTime(2000);
      expect(running?.signals).toEqual(["SIGTERM", "SIGKILL"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a camera with its microphone", () => {
  it("is heard through ffmpeg as well as seen", async () => {
    let started = 0;
    const { spawn: fake, calls } = fakeFfmpeg(() => {});
    // The first ffmpeg reads pictures, the second the microphone.
    const spawn = ((command: string, args: string[]) => {
      const child = (fake as unknown as (c: string, a: string[]) => FakeChild)(command, args);
      started += 1;
      const hears = args.includes("s16le");
      setImmediate(() => {
        if (!hears) child.stdout.write(picture(5));
        else {
          const pcm = Buffer.alloc(9600);
          for (let i = 0; i < 4800; i++) pcm.writeInt16LE(2000, i * 2);
          child.stdout.write(pcm);
        }
      });
      return child;
    }) as unknown as NonNullable<NetworkCameraOptions["spawn"]>;
    const hub = createSensorHub();
    const heard: Int16Array[] = [];
    hub.audioSource.onAudio("camera-porch", (samples) => heard.push(samples));
    const running = startAddedDevices(
      { cameras: [{ name: "Porch", url: "rtsp://cam/1", microphone: true }] },
      hub,
      { log() {}, spawn },
      [networkCameraKind],
    );
    await vi.waitFor(() =>
      expect(hub.status("camera-porch")).toEqual({
        camera: true,
        microphone: true,
        speaker: false,
      }),
    );
    await vi.waitFor(() => expect(heard.length).toBeGreaterThan(0));
    expect(calls.map((call) => call.command)).toEqual(["ffmpeg", "ffmpeg"]);
    expect(started).toBe(2);
    running.close();
  });
});

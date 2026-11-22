import { X509Certificate } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isLocalAddress } from "../../src/server/certificate.js";
import { lanAddresses } from "../../src/server/network.js";
import {
  closed,
  httpGet,
  httpsGet,
  messageQueue,
  ofType,
  openSocket,
  startTestServer,
  type TestServer,
} from "./helpers.js";

describe("https server", () => {
  let t: TestServer;
  beforeAll(async () => {
    t = await startTestServer();
  });
  afterAll(async () => {
    await t.cleanup();
  });

  it("serves over TLS with the generated certificate", async () => {
    const res = await httpsGet(`${t.origin}/console/`, { ca: t.ca, headers: { cookie: t.cookie } });
    expect(res.status).toBe(200);
    expect(res.body).toContain("<title>console</title>");
    expect(res.headers["content-security-policy"]).toContain("default-src 'self'");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("sends the computer to the console and everyone else to the sensor page", async () => {
    const local = await httpsGet(`${t.origin}/`, { ca: t.ca });
    expect(local.status).toBe(302);
    expect(local.headers.location).toBe("/console/");

    const rebound = await httpsGet(`${t.origin}/`, {
      ca: t.ca,
      headers: { Host: "evil.example" },
    });
    expect(rebound.headers.location).toBe("/sensor/");
  });

  it("hides the console from requests for other host names", async () => {
    const res = await httpsGet(`${t.origin}/console/`, {
      ca: t.ca,
      headers: { cookie: t.cookie, Host: `evil.example:${t.server.port}` },
    });
    expect(res.status).toBe(404);
  });

  it("hides the console from requests a proxy on this computer passed on", async () => {
    const proxied = { cookie: t.cookie, "X-Forwarded-For": "203.0.113.7" };
    expect((await httpsGet(`${t.origin}/console/`, { ca: t.ca, headers: proxied })).status).toBe(
      404,
    );
    await expect(
      openSocket(`wss://localhost:${t.server.port}/ws/console`, {
        ca: t.ca,
        origin: t.origin,
        headers: proxied,
      }),
    ).rejects.toThrow("403");
  });

  it("serves the sensor page to anyone", async () => {
    const res = await httpsGet(`${t.origin}/sensor/`, {
      ca: t.ca,
      headers: { Host: `192.168.1.50:${t.server.port}` },
    });
    expect(res.status).toBe(200);
    expect(res.body).toContain("<title>sensors</title>");
  });

  it("gives anyone Varys's authority to trust, and nothing secret", async () => {
    const res = await httpsGet(`${t.origin}/varys.crt`, {
      ca: t.ca,
      headers: { Host: `192.168.1.50:${t.server.port}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/x-x509-ca-cert");
    expect(res.body).not.toContain("PRIVATE KEY");
    expect(Number(res.headers["content-length"])).toBe(new X509Certificate(t.ca).raw.length);
    expect(new X509Certificate(t.ca).ca).toBe(true);
  });

  it("rejects other methods and paths outside the pages", async () => {
    expect((await httpsGet(`${t.origin}/console/`, { ca: t.ca, method: "POST" })).status).toBe(405);
    expect(
      (await httpsGet(`${t.origin}/sensor/..%2f..%2fcerts/server.key`, { ca: t.ca })).status,
    ).toBe(404);
    expect((await httpsGet(`${t.origin}/nope`, { ca: t.ca })).status).toBe(404);
  });

  it("accepts console sockets from the console page and sends status", async () => {
    const socket = await openSocket(`wss://localhost:${t.server.port}/ws/console`, {
      ca: t.ca,
      origin: t.origin,
      headers: { cookie: t.cookie },
    });
    const messages = messageQueue(socket);
    expect(await messages.next(ofType("status"))).toEqual({ type: "status", sensorUrls: [] });

    socket.send("not json");
    socket.send(JSON.stringify({ type: "unknown" }));
    socket.send(JSON.stringify({ type: "refresh" }));
    expect(await messages.next(ofType("status"))).toEqual({ type: "status", sensorUrls: [] });
    socket.close();
  });

  it("closes console sockets that keep sending invalid messages", async () => {
    const socket = await openSocket(`wss://localhost:${t.server.port}/ws/console`, {
      ca: t.ca,
      origin: t.origin,
      headers: { cookie: t.cookie },
    });
    const done = closed(socket);
    for (let i = 0; i < 25; i++) socket.send("{");
    expect((await done).code).toBe(1008);
  });

  it("closes only the socket that sends a frame it can't take, and keeps serving", async () => {
    const consoleSocket = await openSocket(`wss://localhost:${t.server.port}/ws/console`, {
      ca: t.ca,
      origin: t.origin,
      headers: { cookie: t.cookie },
    });
    const tooLarge = closed(consoleSocket);
    consoleSocket.send("x".repeat(128 * 1024));
    expect((await tooLarge).code).toBe(1009);

    // A device that hasn't paired yet, sending text that isn't UTF-8.
    const device = await openSocket(`wss://localhost:${t.server.port}/ws/sensor`, { ca: t.ca });
    const brokenText = closed(device);
    device.send(Buffer.from([0xff, 0xfe]), { binary: false });
    expect((await brokenText).code).toBe(1007);

    const again = await openSocket(`wss://localhost:${t.server.port}/ws/console`, {
      ca: t.ca,
      origin: t.origin,
      headers: { cookie: t.cookie },
    });
    await messageQueue(again).next(ofType("status"));
    again.close();
  });

  it("refuses console sockets without a matching origin", async () => {
    const url = `wss://localhost:${t.server.port}/ws/console`;
    await expect(openSocket(url, { ca: t.ca })).rejects.toThrow("403");
    await expect(openSocket(url, { ca: t.ca, origin: "https://evil.example" })).rejects.toThrow(
      "403",
    );
  });

  it("refuses console sockets for other host names", async () => {
    const host = `evil.example:${t.server.port}`;
    await expect(
      openSocket(`wss://localhost:${t.server.port}/ws/console`, {
        ca: t.ca,
        origin: `https://${host}`,
        headers: { cookie: t.cookie, Host: host },
      }),
    ).rejects.toThrow("403");
  });

  it("refuses unknown socket paths", async () => {
    await expect(
      openSocket(`wss://localhost:${t.server.port}/ws/other`, { ca: t.ca, origin: t.origin }),
    ).rejects.toThrow("404");
  });
});

describe("plain http on the same port", () => {
  let t: TestServer;
  beforeAll(async () => {
    t = await startTestServer();
  });
  afterAll(async () => {
    await t.cleanup();
  });

  it("serves the console to this computer without a certificate", async () => {
    expect(t.server.consoleUrl).toMatch(
      new RegExp(`^http://localhost:${t.server.port}/console/\\?key=[\\w-]{22}$`),
    );
    const res = await httpGet(`http://localhost:${t.server.port}/console/`, {
      headers: { cookie: t.cookie },
    });
    expect(res.status).toBe(200);
    expect(res.body).toContain("<title>console</title>");
    expect(res.headers["content-security-policy"]).toContain("default-src 'self'");
    // HTTPS still answers on the same port.
    const secure = await httpsGet(`${t.origin}/console/`, {
      ca: t.ca,
      headers: { cookie: t.cookie },
    });
    expect(secure.status).toBe(200);
  });

  it("trades the key in the console's link for a cookie, and needs one or the other", async () => {
    const opened = await httpGet(`${t.server.consoleUrl}&tab=setup`);
    expect(opened.status).toBe(302);
    // The address bar drops the key; the rest of the link stays.
    expect(opened.headers.location).toBe("/console/?tab=setup");
    const [cookie = ""] = opened.headers["set-cookie"] ?? [];
    expect(cookie).toMatch(/^varys-console=[\w-]{22}; Path=\/; HttpOnly; SameSite=Strict; /);
    expect(cookie).not.toContain("Secure");
    const secure = await httpsGet(t.server.consoleUrl.replace("http:", "https:"), { ca: t.ca });
    expect(secure.headers["set-cookie"]?.[0]).toMatch(/; Secure$/);
    expect(t.cookie).toBe(cookie.split(";")[0]);

    for (const headers of [{}, { cookie: "varys-console=guessed" }, { cookie: "other=1" }]) {
      const refused = await httpGet(`http://localhost:${t.server.port}/console/`, { headers });
      expect(refused.status).toBe(403);
      expect(refused.body).toBe("Open the console with the link Varys shows when it starts.");
      const asset = await httpGet(`http://localhost:${t.server.port}/console/app.js`, { headers });
      expect(asset.status).toBe(403);
    }
    const wrongKey = await httpGet(`http://localhost:${t.server.port}/console/?key=guessed`);
    expect(wrongKey.status).toBe(403);
    expect(wrongKey.headers["set-cookie"]).toBeUndefined();
    await expect(
      openSocket(`ws://localhost:${t.server.port}/ws/console`, {
        origin: `http://localhost:${t.server.port}`,
        headers: { cookie: "varys-console=guessed" },
      }),
    ).rejects.toThrow("403");
  });

  it("sends requests for other host names to https", async () => {
    const res = await httpGet(`http://localhost:${t.server.port}/sensor/?x=1`, {
      headers: { Host: `192.168.1.50:${t.server.port}` },
    });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`https://192.168.1.50:${t.server.port}/sensor/?x=1`);
    const bad = await httpGet(`http://localhost:${t.server.port}/`, {
      headers: { Host: "a b" },
    });
    expect(bad.status).toBe(400);
  });

  it("accepts console sockets from the http console page only", async () => {
    const origin = `http://localhost:${t.server.port}`;
    const socket = await openSocket(`ws://localhost:${t.server.port}/ws/console`, {
      origin,
      headers: { cookie: t.cookie },
    });
    const messages = messageQueue(socket);
    // Without TLS the first message can come in with the handshake, before the queue listens.
    socket.send(JSON.stringify({ type: "refresh" }));
    expect(await messages.next(ofType("status"))).toEqual({ type: "status", sensorUrls: [] });
    socket.close();

    // An https page can't open the plain socket, nor an http page the TLS one.
    await expect(
      openSocket(`ws://localhost:${t.server.port}/ws/console`, {
        origin: t.origin,
        headers: { cookie: t.cookie },
      }),
    ).rejects.toThrow("403");
    await expect(
      openSocket(`wss://localhost:${t.server.port}/ws/console`, {
        ca: t.ca,
        origin,
        headers: { cookie: t.cookie },
      }),
    ).rejects.toThrow("403");
  });

  it("refuses plain sensor sockets for other host names", async () => {
    const host = `192.168.1.50:${t.server.port}`;
    await expect(
      openSocket(`ws://localhost:${t.server.port}/ws/sensor`, {
        origin: `http://${host}`,
        headers: { Host: host },
      }),
    ).rejects.toThrow("403");
  });
});

const [lanAddress] = lanAddresses();

describe.skipIf(lanAddress === undefined)("https server reached over the network", () => {
  let t: TestServer;
  beforeAll(async () => {
    t = await startTestServer({ host: undefined, addresses: lanAddress ? [lanAddress] : [] });
  });
  afterAll(async () => {
    await t.cleanup();
  });

  it("hides the console even when the Host header says localhost", async () => {
    const host = `localhost:${t.server.port}`;
    const res = await httpsGet(`https://${lanAddress}:${t.server.port}/console/`, {
      headers: { Host: host },
    });
    expect(res.status).toBe(404);
    await expect(
      openSocket(`wss://${lanAddress}:${t.server.port}/ws/console`, {
        origin: `https://${host}`,
        headers: { Host: host },
      }),
    ).rejects.toThrow("403");
  });

  it("sends plain http from the network to https", async () => {
    const res = await httpGet(`http://${lanAddress}:${t.server.port}/console/`, {
      headers: { Host: `localhost:${t.server.port}` },
    });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`https://localhost:${t.server.port}/console/`);
  });

  it("serves the sensor page", async () => {
    // An address Varys's authority may vouch for gets its certificate; any other, such as a
    // container's, the one Varys signs itself.
    const ca = lanAddress !== undefined && isLocalAddress(lanAddress) ? t.ca : t.outside;
    expect(ca).toBeDefined();
    const res = await httpsGet(`https://${lanAddress}:${t.server.port}/sensor/`, { ca: ca ?? "" });
    expect(res.status).toBe(200);
    expect(t.server.sensorUrls).toEqual([`https://${lanAddress}:${t.server.port}/sensor/`]);
  });
});

describe("console device picker", () => {
  it("sends the places and keeps a device picked in the console", async () => {
    const saved: unknown[] = [];
    const t = await startTestServer({
      savePlace: async (...pick) => {
        saved.push(pick);
      },
    });
    try {
      const socket = await openSocket(`wss://localhost:${t.server.port}/ws/console`, {
        ca: t.ca,
        origin: t.origin,
        headers: { cookie: t.cookie },
      });
      const messages = messageQueue(socket);
      expect(await messages.next(ofType("places"))).toMatchObject({
        places: [{ id: "home", chosen: {}, using: {}, options: { speaker: [] } }],
      });
      socket.send(
        JSON.stringify({ type: "use", place: "home", role: "camera", deviceId: "computer" }),
      );
      expect(await messages.next(ofType("places"))).toMatchObject({
        places: [{ id: "home", chosen: { camera: "This computer" } }],
      });
      expect(saved).toEqual([["home", "camera", "This computer"]]);
      socket.close();
    } finally {
      await t.cleanup();
    }
  });
});

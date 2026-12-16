import { X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { localName } from "../../src/server/network.js";
import { httpsGet, startTestServer } from "./helpers.js";

describe("this computer's name on the local network", () => {
  it("is the Mac's Bonjour name, the one in Sharing settings", async () => {
    expect(await localName("darwin", "whatever", async () => "Anns-MacBook-Air")).toBe(
      "anns-macbook-air.local",
    );
  });

  it("is the host name elsewhere, or on a Mac that doesn't say", async () => {
    expect(await localName("linux", "kitchen-pi")).toBe("kitchen-pi.local");
    expect(await localName("win32", "DESKTOP-1A2B3C.home.lan")).toBe("desktop-1a2b3c.local");
    expect(await localName("darwin", "Anns-Mac.local", async () => undefined)).toBe(
      "anns-mac.local",
    );
  });

  it.skipIf(process.platform === "darwin")(
    "falls back to the host name where the Mac's own tool isn't there",
    async () => {
      expect(await localName("darwin", "Anns-Mac.local")).toBe("anns-mac.local");
    },
  );

  it("is none for a name that can't be one", async () => {
    expect(await localName("linux", "")).toBeUndefined();
    expect(await localName("linux", "ann's mac")).toBeUndefined();
    expect(await localName("darwin", "x", async () => "-bad-")).toBeUndefined();
  });
});

describe("the server with a local name", () => {
  it("covers the name in its certificate, and serves the console over HTTPS once trusted", async () => {
    const t = await startTestServer({ localName: "test-mac.local", secureConsole: true });
    try {
      const cert = new X509Certificate(await readFile(join(t.home, "certs", "server.crt")));
      expect(cert.checkHost("test-mac.local")).toBe("test-mac.local");
      expect(t.server.consoleUrl).toMatch(
        new RegExp(`^https://localhost:${t.server.port}/console/\\?key=[\\w-]{22}$`),
      );

      // The phone page learns the name, and may check it reaches the computer there.
      const where = await httpsGet(`${t.origin}/where`, { ca: t.ca });
      expect(JSON.parse(where.body)).toEqual({
        name: "test-mac.local",
        authority: new X509Certificate(t.ca).subject.slice(3),
      });
      // The page on the address fetches it on the name, another origin, so it may be fetched
      // from there: a same-origin policy makes the browser fail that check every time.
      expect(where.headers["cross-origin-resource-policy"]).toBe("cross-origin");
      const page = await httpsGet(`${t.origin}/sensor/`, { ca: t.ca });
      expect(page.headers["content-security-policy"]).toContain(
        "connect-src 'self' https://test-mac.local:*;",
      );
    } finally {
      await t.cleanup();
    }
  });

  it("serves the console over plain HTTP until then", async () => {
    const t = await startTestServer();
    try {
      expect(t.server.consoleUrl).toMatch(
        new RegExp(`^http://localhost:${t.server.port}/console/\\?key=[\\w-]{22}$`),
      );
      expect(JSON.parse((await httpsGet(`${t.origin}/where`, { ca: t.ca })).body)).toEqual({
        authority: new X509Certificate(t.ca).subject.slice(3),
      });
      const page = await httpsGet(`${t.origin}/sensor/`, { ca: t.ca });
      expect(page.headers["content-security-policy"]).toContain("connect-src 'self';");
    } finally {
      await t.cleanup();
    }
  });
  it("follows the computer when it is renamed: certificate, name and the phone page's ways", async () => {
    let name = "old-mac.local";
    const lines: string[] = [];
    const t = await startTestServer({
      localName: name,
      findLocalName: async () => name,
      addresses: ["192.168.1.50"],
      addressCheckMs: 20,
      log: (line) => lines.push(line),
    });
    try {
      name = "new-mac.local";
      // A new certificate is written within a few checks; a busy Windows runner takes seconds.
      await expect
        .poll(
          async () =>
            new X509Certificate(await readFile(join(t.home, "certs", "server.crt"))).checkHost(
              "new-mac.local",
            ),
          { timeout: 5000 },
        )
        .toBe("new-mac.local");
      expect(lines).toContain("this computer is called new-mac.local on the network now");
      const where = await httpsGet(`${t.origin}/where`, { ca: t.ca });
      expect(JSON.parse(where.body).name).toBe("new-mac.local");
      // The phone page may try the new name and each address, should its own way stop working.
      const page = await httpsGet(`${t.origin}/sensor/`, { ca: t.ca });
      expect(page.headers["content-security-policy"]).toContain(
        "connect-src 'self' https://new-mac.local:* https://192.168.1.50:*;",
      );
    } finally {
      await t.cleanup();
    }
  });
});

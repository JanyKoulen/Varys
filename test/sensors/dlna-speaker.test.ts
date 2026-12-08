import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { createLineServer } from "../../src/sensors/cast-lines.js";
import { createDlnaSpeaker, lineMetadata, soapBody } from "../../src/sensors/dlna-speaker.js";

/** A short line of audio. */
async function* line() {
  yield { sampleRate: 24_000, channels: 1, samples: new Int16Array(240) };
}

describe("a DLNA speaker", () => {
  it("is told to play each line from an address nobody can guess, then to stop", async () => {
    const lines = createLineServer();
    const requests: { action: string; body: string }[] = [];
    const fetcher = (async (_url: string, init?: RequestInit) => {
      requests.push({
        action: (init?.headers as Record<string, string> | undefined)?.SOAPACTION ?? "",
        body: String(init?.body),
      });
      return new Response("<ok/>");
    }) as typeof fetch;
    const speaker = createDlnaSpeaker({
      control: () => "http://192.168.1.22:9197/upnp/control/AVTransport1",
      lines,
      fetcher,
      localAddress: async () => "192.168.1.31",
    });
    // The line and the time the renderer gets after it pass on a fake clock, at once.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.setTimerTickMode("nextTimerAsync");
    try {
      await speaker.play(line());
    } finally {
      vi.useRealTimers();
      lines.close();
    }
    expect(requests.map((request) => request.action.split("#")[1])).toEqual([
      'SetAVTransportURI"',
      'Play"',
      'Stop"',
    ]);
    expect(requests[0]?.body).toMatch(/http:\/\/192\.168\.1\.31:\d+\/cast\/[0-9a-f]{32}\.wav/);
  });

  it("says why when the renderer says no", async () => {
    const lines = createLineServer();
    const speaker = createDlnaSpeaker({
      control: () => "http://192.168.1.22:9197/upnp/control/AVTransport1",
      lines,
      fetcher: (async () => new Response("", { status: 500 })) as typeof fetch,
      localAddress: async () => "192.168.1.31",
    });
    await expect(speaker.play(line())).rejects.toThrow("said no to SetAVTransportURI (HTTP 500)");
    lines.close();
  });

  it("doesn't send play requests where a redirect points", async () => {
    let followed = false;
    const server = createServer((request, response) => {
      if (request.url === "/control") {
        response.writeHead(307, { location: "/elsewhere" }).end();
        return;
      }
      followed = true;
      response.end("<ok/>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const lines = createLineServer();
    const speaker = createDlnaSpeaker({
      control: () => `http://127.0.0.1:${port}/control`,
      lines,
      localAddress: async () => "127.0.0.1",
    });
    try {
      await expect(speaker.play(line())).rejects.toThrow("(HTTP 307)");
      expect(followed).toBe(false);
    } finally {
      lines.close();
      server.close();
    }
  });

  it("escapes what it sends", () => {
    expect(soapBody("Play", { Speed: "<1>" })).toContain("<Speed>&lt;1&gt;</Speed>");
    expect(lineMetadata("http://a/b?c=1&d=2")).toContain("http://a/b?c=1&amp;d=2");
  });
});

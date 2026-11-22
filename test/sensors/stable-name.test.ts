import { describe, expect, it } from "vitest";
import { type PageFetch, WHERE_PATH, whereToPair } from "../../src/sensors/page/stable-name.js";
import { WHERE_PATH as SERVED } from "../../src/server/https-server.js";

const byAddress = { protocol: "https:", hostname: "192.168.1.50", port: "8443" };

/** Answers the page's own question with `name`; the name itself answers unless `unreachable`. */
function computer(name: unknown, unreachable = false) {
  const asked: [string, Parameters<PageFetch>[1]][] = [];
  const fetcher: PageFetch = async (input, init) => {
    asked.push([input, init]);
    if (input === WHERE_PATH)
      return new Response(JSON.stringify(name === undefined ? {} : { name }));
    if (unreachable) throw new TypeError("Failed to fetch");
    return new Response(null, { status: 200 });
  };
  return { fetcher, asked };
}

describe("moving the phone page to the computer's name", () => {
  it("asks where the server says", () => {
    expect(WHERE_PATH).toBe(SERVED);
  });

  it("moves when the phone reaches the name with a certificate it trusts", async () => {
    const { fetcher, asked } = computer("anns-mac.local");
    expect(await whereToPair({ location: byAddress, fetch: fetcher })).toEqual({
      at: "name",
      origin: "https://anns-mac.local:8443",
    });
    expect(asked[1]?.[0]).toBe("https://anns-mac.local:8443/where");
    expect(asked[1]?.[1]).toMatchObject({ mode: "no-cors", credentials: "omit" });
  });

  it("stays when the name doesn't answer or the phone doesn't trust its certificate", async () => {
    const { fetcher } = computer("anns-mac.local", true);
    expect(await whereToPair({ location: byAddress, fetch: fetcher })).toEqual({ at: "address" });
  });

  it("stays on the address when the computer has no name", async () => {
    expect(await whereToPair({ location: byAddress, fetch: computer(undefined).fetcher })).toEqual({
      at: "address",
    });
  });

  it("pairs right there once the page moved to the name, instead of guiding the phone again", async () => {
    const there = { ...byAddress, hostname: "anns-mac.local" };
    const { fetcher } = computer("anns-mac.local");
    expect(await whereToPair({ location: there, fetch: fetcher })).toEqual({ at: "here" });
  });

  it("goes nowhere but a .local name", async () => {
    for (const name of [
      "evil.example.com",
      "anns-mac.local/x",
      "anns-mac.local@evil.example",
      42,
    ]) {
      const { fetcher, asked } = computer(name);
      expect(await whereToPair({ location: byAddress, fetch: fetcher })).toEqual({ at: "address" });
      expect(asked).toHaveLength(1);
    }
  });
});

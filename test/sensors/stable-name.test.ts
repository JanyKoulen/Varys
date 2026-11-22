import { describe, expect, it } from "vitest";
import { type PageFetch, stableOrigin, WHERE_PATH } from "../../src/sensors/page/stable-name.js";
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
    expect(await stableOrigin({ location: byAddress, fetch: fetcher })).toBe(
      "https://anns-mac.local:8443",
    );
    expect(asked[1]?.[0]).toBe("https://anns-mac.local:8443/where");
    expect(asked[1]?.[1]).toMatchObject({ mode: "no-cors", credentials: "omit" });
  });

  it("stays when the name doesn't answer or the phone doesn't trust its certificate", async () => {
    const { fetcher } = computer("anns-mac.local", true);
    expect(await stableOrigin({ location: byAddress, fetch: fetcher })).toBeUndefined();
  });

  it("stays when it is already there, or the computer has no name", async () => {
    const there = { ...byAddress, hostname: "anns-mac.local" };
    expect(
      await stableOrigin({ location: there, fetch: computer("anns-mac.local").fetcher }),
    ).toBeUndefined();
    expect(
      await stableOrigin({ location: byAddress, fetch: computer(undefined).fetcher }),
    ).toBeUndefined();
  });

  it("goes nowhere but a .local name", async () => {
    for (const name of [
      "evil.example.com",
      "anns-mac.local/x",
      "anns-mac.local@evil.example",
      42,
    ]) {
      const { fetcher, asked } = computer(name);
      expect(await stableOrigin({ location: byAddress, fetch: fetcher })).toBeUndefined();
      expect(asked).toHaveLength(1);
    }
  });
});

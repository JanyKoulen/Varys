import { describe, expect, it } from "vitest";
import {
  anotherWay,
  keepOrigins,
  keptOrigins,
  movedAddress,
  takeHandedToken,
} from "../../src/sensors/page/other-ways.js";

function store() {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
  };
}

const token = "a".repeat(43);

describe("the phone page's other ways to the computer", () => {
  it("keeps only real https ways the computer told it", () => {
    const kept = store();
    keepOrigins(kept, [
      "https://anns-mac.local:8443",
      "https://192.168.1.20:8443",
      "javascript:alert(1)",
      "https://evil.example/path",
    ]);
    expect(keptOrigins(kept)).toEqual(["https://anns-mac.local:8443", "https://192.168.1.20:8443"]);
    expect(keptOrigins(store())).toEqual([]);
  });

  it("moves to the first other way that answers with a trusted certificate", async () => {
    const tried: string[] = [];
    const way = await anotherWay({
      origins: ["https://old-mac.local:8443", "https://10.0.0.9:8443", "https://192.168.1.20:8443"],
      here: "https://old-mac.local:8443",
      fetch: async (input) => {
        tried.push(input);
        // The old address isn't this computer's any more.
        if (input.startsWith("https://10.0.0.9")) throw new TypeError("Failed to fetch");
        return {};
      },
    });
    expect(way).toBe("https://192.168.1.20:8443");
    expect(tried).toEqual(["https://10.0.0.9:8443/where", "https://192.168.1.20:8443/where"]);
    expect(
      await anotherWay({
        origins: ["https://old-mac.local:8443"],
        here: "https://old-mac.local:8443",
        fetch: async () => ({}),
      }),
    ).toBeUndefined();
  });

  it("takes the pairing along in the address, and out of the address bar at once", () => {
    const address = movedAddress("https://192.168.1.20:8443", token);
    expect(address).toBe(`https://192.168.1.20:8443/sensor/#hello=${token}`);
    const replaced: string[] = [];
    const history = { replaceState: (_d: null, _u: string, url: string) => replaced.push(url) };
    expect(
      takeHandedToken({ hash: `#hello=${token}`, pathname: "/sensor/", search: "" }, history),
    ).toBe(token);
    expect(replaced).toEqual(["/sensor/"]);
    expect(
      takeHandedToken({ hash: "#hello=short", pathname: "/sensor/", search: "" }, history),
    ).toBeUndefined();
  });
});

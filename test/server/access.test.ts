import type { IncomingMessage } from "node:http";
import type { NetworkInterfaceInfo } from "node:os";
import { describe, expect, it } from "vitest";
import { hostnameOf, isLocalRequest, isSameOrigin, originOf } from "../../src/server/access.js";
import { isLoopbackAddress, lanAddresses } from "../../src/server/network.js";
import { resolveInside } from "../../src/server/static-files.js";

describe("isLoopbackAddress", () => {
  it.each([
    ["127.0.0.1", true],
    ["127.1.2.3", true],
    ["::1", true],
    ["::ffff:127.0.0.1", true],
    ["192.168.1.50", false],
    ["::ffff:192.168.1.50", false],
    ["fe80::1", false],
    ["localhost", false],
    [undefined, false],
  ])("%s -> %s", (address, expected) => {
    expect(isLoopbackAddress(address)).toBe(expected);
  });
});

describe("hostnameOf", () => {
  it.each([
    ["localhost:8443", "localhost"],
    ["LOCALHOST", "localhost"],
    ["[::1]:8443", "[::1]"],
    ["192.168.1.50:8443", "192.168.1.50"],
    ["localhost:8443/evil", undefined],
    ["user@localhost", undefined],
    ["", undefined],
    [undefined, undefined],
  ])("%s -> %s", (host, expected) => {
    expect(hostnameOf(host)).toBe(expected);
  });
});

describe("isLocalRequest", () => {
  it("accepts loopback connections addressed to localhost", () => {
    expect(isLocalRequest({ remoteAddress: "127.0.0.1", host: "localhost:8443" })).toBe(true);
    expect(isLocalRequest({ remoteAddress: "::1", host: "[::1]:8443" })).toBe(true);
    expect(isLocalRequest({ remoteAddress: "::ffff:127.0.0.1", host: "127.0.0.1:8443" })).toBe(
      true,
    );
  });

  it("rejects connections from the network even when they claim to be localhost", () => {
    expect(isLocalRequest({ remoteAddress: "192.168.1.50", host: "localhost:8443" })).toBe(false);
  });

  it("rejects loopback connections for other host names (DNS rebinding)", () => {
    expect(isLocalRequest({ remoteAddress: "127.0.0.1", host: "evil.example:8443" })).toBe(false);
    expect(isLocalRequest({ remoteAddress: "127.0.0.1", host: "192.168.1.50:8443" })).toBe(false);
    expect(isLocalRequest({ remoteAddress: "127.0.0.1", host: undefined })).toBe(false);
  });

  it("rejects requests a proxy on this computer passed on, even for localhost", () => {
    expect(
      isLocalRequest({ remoteAddress: "127.0.0.1", host: "localhost:8443", proxied: true }),
    ).toBe(false);
  });
});

describe("originOf", () => {
  const request = (headers: Record<string, string>) =>
    ({
      socket: { remoteAddress: "127.0.0.1" },
      headers: { host: "localhost:8443", ...headers },
    }) as unknown as IncomingMessage;

  it("reads the address and Host header of a request straight from a browser", () => {
    expect(originOf(request({}))).toEqual({
      remoteAddress: "127.0.0.1",
      host: "localhost:8443",
      proxied: false,
    });
  });

  it.each([
    "forwarded",
    "via",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-real-ip",
    "cf-connecting-ip",
    "true-client-ip",
    "tailscale-funnel-request",
  ])("marks a request with %s as proxied", (header) => {
    expect(originOf(request({ [header]: "203.0.113.7" })).proxied).toBe(true);
  });
});

describe("isSameOrigin", () => {
  it("requires the origin to match the host over https", () => {
    expect(isSameOrigin("https://localhost:8443", "localhost:8443")).toBe(true);
    expect(isSameOrigin("http://localhost:8443", "localhost:8443")).toBe(false);
    expect(isSameOrigin("https://evil.example", "localhost:8443")).toBe(false);
    expect(isSameOrigin(undefined, "localhost:8443")).toBe(false);
    expect(isSameOrigin("https://localhost:8443", undefined)).toBe(false);
  });

  it("matches http pages when asked for plain http", () => {
    expect(isSameOrigin("http://localhost:8443", "localhost:8443", "http")).toBe(true);
    expect(isSameOrigin("https://localhost:8443", "localhost:8443", "http")).toBe(false);
  });
});

describe("lanAddresses", () => {
  it("lists external IPv4 addresses, private ranges first", () => {
    const v4 = (address: string, internal = false): NetworkInterfaceInfo => ({
      address,
      family: "IPv4",
      internal,
      netmask: "255.255.255.0",
      mac: "00:00:00:00:00:00",
      cidr: null,
    });
    const addresses = lanAddresses({
      lo: [v4("127.0.0.1", true)],
      eth0: [
        v4("203.0.113.9"),
        {
          address: "fe80::1",
          family: "IPv6",
          internal: false,
          netmask: "ffff:ffff:ffff:ffff::",
          mac: "00:00:00:00:00:00",
          cidr: null,
          scopeid: 1,
        },
      ],
      wlan0: [v4("192.168.1.50"), v4("169.254.10.10")],
    });
    expect(addresses).toEqual(["192.168.1.50", "203.0.113.9"]);
  });

  it("puts Docker, WSL and VPN networks after the real one, but keeps them", () => {
    const v4 = (address: string): NetworkInterfaceInfo => ({
      address,
      family: "IPv4",
      internal: false,
      netmask: "255.255.0.0",
      mac: "00:00:00:00:00:00",
      cidr: null,
    });
    // Windows lists Hyper-V's switches before Wi-Fi; a campus network gives a public address.
    expect(
      lanAddresses({
        "vEthernet (WSL)": [v4("172.25.80.1")],
        docker0: [v4("172.17.0.1")],
        tailscale0: [v4("100.101.102.103")],
        eth0: [v4("203.0.113.15")],
      }),
    ).toEqual(["203.0.113.15", "172.25.80.1", "172.17.0.1", "100.101.102.103"]);
    expect(lanAddresses({ utun4: [v4("10.8.0.2")] })).toEqual(["10.8.0.2"]);
  });
});

describe("resolveInside", () => {
  const root = "/srv/pages";

  it("maps paths inside the root", () => {
    expect(resolveInside(root, "/")).toMatch(/index\.html$/);
    expect(resolveInside(root, "/main.js")).toMatch(/main\.js$/);
  });

  it.each(["/../secret", "/%2e%2e/secret", "/..%2fsecret", "/a\\..\\..\\b", "/%00", "/%E0%A4%A"])(
    "rejects %s",
    (path) => {
      expect(resolveInside(root, path)).toBeUndefined();
    },
  );
});

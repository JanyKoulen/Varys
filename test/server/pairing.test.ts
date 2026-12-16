import { describe, expect, it } from "vitest";
import { createPairingTokens, PAIRING_TTL_MS, pairingLink } from "../../src/server/pairing.js";
import { digestsEqual, hashToken, newToken } from "../../src/server/tokens.js";

describe("tokens", () => {
  it("are 256-bit, URL-safe and unique", () => {
    const token = newToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(token, "base64url")).toHaveLength(32);
    expect(new Set(Array.from({ length: 100 }, newToken)).size).toBe(100);
  });

  it("compare digests in constant time and reject mismatches", () => {
    const hash = hashToken("alex");
    expect(digestsEqual(hash, hashToken("alex"))).toBe(true);
    expect(digestsEqual(hash, hashToken("sam"))).toBe(false);
    expect(digestsEqual(hash, "")).toBe(false);
    expect(digestsEqual("", "")).toBe(false);
  });
});

describe("pairing links", () => {
  it("open the phone page on plain http, with the code in the fragment", () => {
    expect(pairingLink("https://192.168.1.50:8443/sensor/", "abc")).toBe(
      "http://192.168.1.50:8443/sensor/#pair=abc",
    );
  });
});

describe("pairing tokens", () => {
  it("work exactly once", () => {
    const tokens = createPairingTokens();
    const { token } = tokens.create();
    expect(tokens.consume(token)).toBe(true);
    expect(tokens.consume(token)).toBe(false);
  });

  it("expire after ten minutes", () => {
    let time = 1_000_000;
    const tokens = createPairingTokens(() => time);
    const early = tokens.create();
    const late = tokens.create();
    expect(early.expiresAt).toBe(time + PAIRING_TTL_MS);
    expect(PAIRING_TTL_MS).toBe(10 * 60 * 1000);

    time += PAIRING_TTL_MS - 1;
    expect(tokens.consume(early.token)).toBe(true);
    time += 1;
    expect(tokens.consume(late.token)).toBe(false);
  });

  it("reject tokens that were never issued", () => {
    const tokens = createPairingTokens();
    tokens.create();
    expect(tokens.consume(newToken())).toBe(false);
  });

  it("keep only the most recent few codes alive", () => {
    const tokens = createPairingTokens();
    const codes = Array.from({ length: 6 }, () => tokens.create());
    expect(tokens.consume(codes[0]?.token ?? "")).toBe(false);
    expect(tokens.consume(codes[5]?.token ?? "")).toBe(true);
  });
});

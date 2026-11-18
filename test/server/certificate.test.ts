import { createHash, createPrivateKey, X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  certificateCovers,
  createSelfSignedCertificate,
  keyFingerprint,
  loadOrCreateCertificate,
} from "../../src/server/certificate.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const names = { hostnames: ["localhost"], addresses: ["127.0.0.1", "::1", "192.168.1.50"] };

describe("createSelfSignedCertificate", () => {
  const { cert, key } = createSelfSignedCertificate(names);
  const parsed = new X509Certificate(cert);

  it("is self-signed with a matching private key", () => {
    expect(parsed.verify(parsed.publicKey)).toBe(true);
    expect(parsed.subject).toBe(parsed.issuer);
    expect(key).toContain("BEGIN PRIVATE KEY");
    expect(parsed.ca).toBe(false);
  });

  it("covers localhost and every address", () => {
    expect(parsed.checkHost("localhost")).toBe("localhost");
    expect(parsed.checkIP("127.0.0.1")).toBe("127.0.0.1");
    expect(parsed.checkIP("::1")).toBeDefined();
    expect(parsed.checkIP("192.168.1.50")).toBe("192.168.1.50");
    expect(parsed.checkIP("192.168.1.51")).toBeUndefined();
    expect(parsed.checkHost("example.com")).toBeUndefined();
  });

  it("is a server certificate valid for at most 825 days", () => {
    expect(parsed.keyUsage).toEqual(["1.3.6.1.5.5.7.3.1"]);
    const days = (Date.parse(parsed.validTo) - Date.parse(parsed.validFrom)) / DAY_MS;
    expect(days).toBeGreaterThan(300);
    expect(days).toBeLessThanOrEqual(825);
  });

  it("uses a fresh positive serial number each time", () => {
    const other = new X509Certificate(createSelfSignedCertificate(names).cert);
    expect(other.serialNumber).not.toBe(parsed.serialNumber);
    expect(Number.parseInt(parsed.serialNumber.slice(0, 2), 16)).toBeLessThan(0x80);
  });
});

describe("certificateCovers", () => {
  const now = new Date("2026-10-18T00:00:00Z");
  const { cert } = createSelfSignedCertificate({ ...names, now });

  it("accepts a fresh certificate for the same names", () => {
    expect(certificateCovers(cert, { ...names, now })).toBe(true);
  });

  it("rejects a certificate missing a new address", () => {
    expect(certificateCovers(cert, { ...names, addresses: ["10.0.0.7"], now })).toBe(false);
  });

  it("rejects a certificate that expires within 30 days", () => {
    expect(certificateCovers(cert, { ...names, now: new Date(now.getTime() + 380 * DAY_MS) })).toBe(
      false,
    );
  });

  it("rejects garbage", () => {
    expect(certificateCovers("not a certificate", names)).toBe(false);
  });
});

describe("loadOrCreateCertificate", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "varys-certs-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("creates the certificate once and reuses it", async () => {
    const certsDir = join(dir, "certs");
    const first = await loadOrCreateCertificate(certsDir, names);
    const second = await loadOrCreateCertificate(certsDir, names);
    expect(first.generated).toBe(true);
    expect(second.generated).toBe(false);
    expect(second.cert).toBe(first.cert);
    expect(await readFile(join(certsDir, "server.crt"), "utf8")).toBe(first.cert);
  });

  it("regenerates when the network address changes", async () => {
    const certsDir = join(dir, "certs");
    const first = await loadOrCreateCertificate(certsDir, names);
    const moved = await loadOrCreateCertificate(certsDir, { ...names, addresses: ["10.0.0.7"] });
    expect(moved.generated).toBe(true);
    expect(moved.cert).not.toBe(first.cert);
    // Same key, so a device that pinned it still trusts Varys at its new address.
    expect(moved.key).toBe(first.key);
    expect(keyFingerprint(moved.cert)).toBe(keyFingerprint(first.cert));
    expect(new X509Certificate(moved.cert).fingerprint256).not.toBe(
      new X509Certificate(first.cert).fingerprint256,
    );
  });

  it("keeps covering earlier addresses, so going back to a network keeps the certificate", async () => {
    const certsDir = join(dir, "certs");
    const home = await loadOrCreateCertificate(certsDir, names);
    // On the phone's hotspot: a new certificate, for the hotspot and still for home.
    const hotspot = { ...names, addresses: ["127.0.0.1", "::1", "172.20.10.2"] };
    const away = await loadOrCreateCertificate(certsDir, hotspot);
    expect(away.generated).toBe(true);
    expect(certificateCovers(away.cert, names)).toBe(true);
    expect(certificateCovers(away.cert, hotspot)).toBe(true);
    // Back home, and on the hotspot again: the same certificate, which phones already accepted.
    const back = await loadOrCreateCertificate(certsDir, names);
    const again = await loadOrCreateCertificate(certsDir, hotspot);
    expect(back).toMatchObject({ generated: false, cert: away.cert });
    expect(again).toMatchObject({ generated: false, cert: away.cert });
    expect(keyFingerprint(away.cert)).toBe(keyFingerprint(home.cert));
  });

  it("keeps only the last few earlier addresses, newest first", async () => {
    const certsDir = join(dir, "certs");
    const at = (n: number) => ({ ...names, addresses: ["127.0.0.1", "::1", `10.0.0.${n}`] });
    for (let n = 1; n <= 12; n++) await loadOrCreateCertificate(certsDir, at(n));
    const { cert } = await loadOrCreateCertificate(certsDir, at(12));
    const covers = (n: number) => certificateCovers(cert, at(n));
    // 10.0.0.12 now, and the eight before it; the oldest are dropped.
    expect([12, 11, 4].map(covers)).toEqual([true, true, true]);
    expect([3, 2, 1].map(covers)).toEqual([false, false, false]);
    const ips = (new X509Certificate(cert).subjectAltName ?? "").match(/IP Address/g) ?? [];
    expect(ips).toHaveLength(2 + 1 + 8);
  });

  it("makes a new key when the old one can't be used", async () => {
    const certsDir = join(dir, "certs");
    const first = await loadOrCreateCertificate(certsDir, names);
    await writeFile(join(certsDir, "server.key"), "not a key");
    const second = await loadOrCreateCertificate(certsDir, names);
    expect(second.generated).toBe(true);
    expect(keyFingerprint(second.cert)).not.toBe(keyFingerprint(first.cert));
    expect(new X509Certificate(second.cert).checkPrivateKey(createPrivateKey(second.key))).toBe(
      true,
    );
  });

  it("gives the key's fingerprint as the SHA-256 of its public key", async () => {
    const { cert } = createSelfSignedCertificate(names);
    const spki = new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" });
    expect(keyFingerprint(cert)).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    expect(keyFingerprint(cert).replaceAll(":", "").toLowerCase()).toBe(
      createHash("sha256").update(spki).digest("hex"),
    );
  });

  it.skipIf(process.platform === "win32")(
    "keeps the private key readable by the owner only",
    async () => {
      const certsDir = join(dir, "certs");
      await loadOrCreateCertificate(certsDir, names);
      expect((await stat(join(certsDir, "server.key"))).mode & 0o777).toBe(0o600);
      expect((await stat(certsDir)).mode & 0o777).toBe(0o700);
    },
  );
});

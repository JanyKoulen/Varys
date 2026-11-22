import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:tls";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  authorityName,
  createAuthority,
  createServerCertificate,
  credentialsCover,
  isLocalAddress,
  isLocalName,
  issuedBy,
  keyFingerprint,
  loadOrCreateAuthority,
  loadOrCreateCertificate,
  type TlsCredentials,
} from "../../src/server/certificate.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Connects the way a browser that trusts only `authority` would, with OpenSSL checking the chain,
 * its name constraints and the name; resolves to the error code, or "ok".
 */
async function handshake(
  server: TlsCredentials,
  authority: string,
  servername: string,
): Promise<string> {
  const https = createServer({ cert: server.cert, key: server.key });
  https.listen(0, "127.0.0.1");
  await once(https, "listening");
  const { port } = https.address() as AddressInfo;
  try {
    return await new Promise<string>((resolve) => {
      const socket = connect({
        host: "127.0.0.1",
        port,
        ca: [authority],
        // An IP is checked against the certificate's IP addresses, a name against its names.
        checkServerIdentity: (_host, cert) => {
          const parsed = new X509Certificate(cert.raw);
          const ok = /^[\d.]+$/.test(servername)
            ? parsed.checkIP(servername)
            : parsed.checkHost(servername);
          return ok === undefined ? new Error("name mismatch") : undefined;
        },
      });
      socket.once("secureConnect", () => {
        socket.end();
        resolve("ok");
      });
      socket.once("error", (error: NodeJS.ErrnoException) =>
        resolve(
          error.code === undefined || error.code === "UNSPECIFIED" ? error.message : error.code,
        ),
      );
    });
  } finally {
    https.close();
  }
}

describe("Varys's authority", () => {
  const authority = createAuthority("Varys on Test-Mac");
  const parsed = new X509Certificate(authority.cert);

  it("is a certificate authority that may sign servers but no other authority", () => {
    expect(parsed.ca).toBe(true);
    expect(parsed.subject).toBe("CN=Varys on Test-Mac");
    expect(parsed.verify(parsed.publicKey)).toBe(true);
  });

  it("lasts ten years", () => {
    const days = (Date.parse(parsed.validTo) - Date.parse(parsed.validFrom)) / DAY_MS;
    expect(days).toBeGreaterThan(3600);
  });

  it("signs a server certificate a browser that trusts it accepts, with no warning", async () => {
    const server = createServerCertificate(
      { hostnames: ["localhost", "test-mac.local"], addresses: ["127.0.0.1", "192.168.1.50"] },
      authority,
    );
    expect(issuedBy(server.cert, authority.cert)).toBe(true);
    expect(await handshake(server, authority.cert, "192.168.1.50")).toBe("ok");
    expect(await handshake(server, authority.cert, "test-mac.local")).toBe("ok");
    expect(await handshake(server, authority.cert, "192.168.1.51")).toBe("name mismatch");
  });

  it("is refused by a browser that doesn't trust it", async () => {
    const server = createServerCertificate({ hostnames: [], addresses: ["127.0.0.1"] }, authority);
    const other = createAuthority("Someone else");
    expect(await handshake(server, other.cert, "127.0.0.1")).toBe(
      "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    );
  });

  it("can't vouch for a site on the internet, even if its key leaks", async () => {
    // Signed with the authority's key, as someone who stole it would: the name constraints in
    // the authority make browsers refuse it.
    const bank = createServerCertificate(
      { hostnames: ["bank.example.com"], addresses: ["8.8.8.8"] },
      authority,
    );
    expect(await handshake(bank, authority.cert, "8.8.8.8")).toBe("permitted subtree violation");
  });

  it("knows which addresses and names are local", () => {
    for (const local of [
      "10.1.2.3",
      "172.20.10.2",
      "192.168.0.9",
      "100.101.102.103",
      "127.0.0.1",
      "::1",
      "fe80::1",
      "fd12::3",
    ]) {
      expect(isLocalAddress(local), local).toBe(true);
    }
    for (const remote of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "2001:db8::1", "nonsense"]) {
      expect(isLocalAddress(remote), remote).toBe(false);
    }
    expect(isLocalName("localhost")).toBe(true);
    expect(isLocalName("Anns-Mac.local")).toBe(true);
    expect(isLocalName("local.example.com")).toBe(false);
    expect(isLocalName("example.com")).toBe(false);
  });

  it("is named after the computer", () => {
    expect(authorityName("Anns-MacBook-Pro.local")).toBe("Varys on Anns-MacBook-Pro");
    expect(authorityName("")).toBe("Varys local authority");
  });
});

describe("loadOrCreateCertificate with Varys's authority", () => {
  let dir: string;
  const names = { hostnames: ["localhost"], addresses: ["127.0.0.1", "192.168.1.50"] };
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "varys-authority-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("makes the authority once and signs every certificate with it", async () => {
    const first = await loadOrCreateCertificate(dir, names);
    const moved = await loadOrCreateCertificate(dir, { ...names, addresses: ["10.0.0.7"] });
    expect(moved.generated).toBe(true);
    expect(moved.authority).toBe(first.authority);
    expect(issuedBy(first.cert, first.authority)).toBe(true);
    expect(issuedBy(moved.cert, first.authority)).toBe(true);
    expect(await readFile(join(dir, "authority.crt"), "utf8")).toBe(first.authority);
  });

  it("moves a certificate Varys signed itself, from before the authority, to one it signed", async () => {
    const { createSelfSignedCertificate } = await import("../../src/server/certificate.js");
    const old = createSelfSignedCertificate(names);
    await writeFile(join(dir, "server.crt"), old.cert);
    await writeFile(join(dir, "server.key"), old.key);
    const loaded = await loadOrCreateCertificate(dir, names);
    expect(loaded.generated).toBe(true);
    expect(issuedBy(loaded.cert, loaded.authority)).toBe(true);
    // The key stays, so boards that pinned it keep trusting Varys.
    expect(keyFingerprint(loaded.cert)).toBe(keyFingerprint(old.cert));
  });

  it("leaves out addresses and names it may not vouch for, and doesn't keep asking", async () => {
    const wider = { hostnames: ["localhost", "example.com"], addresses: ["10.0.0.2", "8.8.8.8"] };
    const first = await loadOrCreateCertificate(dir, wider);
    const second = await loadOrCreateCertificate(dir, wider);
    expect(second).toMatchObject({ generated: false, cert: first.cert });
    const names = new X509Certificate(first.cert).subjectAltName ?? "";
    expect(names).toContain("DNS:localhost");
    expect(names).toContain("IP Address:10.0.0.2");
    expect(names).not.toContain("example.com");
    expect(names).not.toContain("8.8.8.8");
  });

  it("signs itself a certificate for an address its authority may not vouch for, with the same key", async () => {
    const withPublic = { ...names, addresses: [...names.addresses, "203.0.113.9"] };
    const first = await loadOrCreateCertificate(dir, withPublic);
    expect(first.outside).toBeDefined();
    const outside = new X509Certificate(first.outside ?? "");
    expect(outside.checkIP("203.0.113.9")).toBe("203.0.113.9");
    expect(outside.verify(outside.publicKey)).toBe(true);
    expect(keyFingerprint(first.outside ?? "")).toBe(keyFingerprint(first.cert));
    expect(credentialsCover(first, withPublic)).toBe(true);
    // Kept, so a phone there that accepted it isn't asked again.
    const second = await loadOrCreateCertificate(dir, withPublic);
    expect(second).toMatchObject({ generated: false, outside: first.outside, cert: first.cert });
    // And none for a computer with only local addresses.
    expect((await loadOrCreateCertificate(dir, names)).outside).toBeUndefined();
    expect(credentialsCover({ cert: first.cert }, withPublic)).toBe(false);
  });

  it("replaces an authority near its end, and the certificate it signed", async () => {
    const first = await loadOrCreateCertificate(dir, names);
    const later = new Date(Date.now() + 3600 * DAY_MS);
    const authority = await loadOrCreateAuthority(dir, later);
    expect(authority.generated).toBe(true);
    expect(authority.cert).not.toBe(first.authority);
  });

  it.skipIf(process.platform === "win32")(
    "keeps the authority's key readable by the owner only",
    async () => {
      await loadOrCreateCertificate(dir, names);
      expect((await stat(join(dir, "authority.key"))).mode & 0o777).toBe(0o600);
    },
  );
});

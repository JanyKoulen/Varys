import { X509Certificate } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadOrCreateCertificate } from "../../src/server/certificate.js";
import {
  consoleOverHttps,
  phoneSteps,
  readAuthority,
  trustHere,
  trustState,
  untrustHere,
} from "../../src/setup/trust.js";

let home: string;
let userHome: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "varys-trust-"));
  userHome = join(home, "user");
  await mkdir(userHome);
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

async function withCertificate(): Promise<X509Certificate> {
  const { authority } = await loadOrCreateCertificate(join(home, "certs"), {
    hostnames: ["localhost"],
    addresses: ["127.0.0.1", "192.168.1.50"],
  });
  return new X509Certificate(authority);
}

/** Records each program run and answers with `codes` in turn (0 when they run out). */
function fakeExec(...codes: Array<number | null>) {
  const runs: string[][] = [];
  const exec = async (command: string, args: string[]) => {
    runs.push([command, ...args]);
    return codes.length > 0 ? (codes.shift() ?? null) : 0;
  };
  return { runs, exec };
}

describe("trusting Varys's certificate on this computer", () => {
  it("knows nothing before Varys made its certificate", async () => {
    const { exec, runs } = fakeExec();
    expect(await trustState(home, { platform: "darwin", exec, userHome })).toBe("unknown");
    expect((await trustHere(home, { platform: "darwin", exec, userHome })).ok).toBe(false);
    expect(runs).toEqual([]);
  });

  it("on a Mac, asks macOS's own check and trusts it for websites only, in the user's keychain", async () => {
    await withCertificate();
    const { exec, runs } = fakeExec(1, 0);
    expect(await trustState(home, { platform: "darwin", exec, userHome })).toBe("not trusted");
    expect(runs[0]?.slice(0, 2)).toEqual(["security", "verify-cert"]);
    expect(runs[0]).toContain(join(home, "certs", "server.crt"));

    expect(await trustHere(home, { platform: "darwin", exec, userHome })).toEqual({
      ok: true,
      message: "This Mac trusts Varys's certificate.",
    });
    expect(runs[1]).toEqual([
      "security",
      "add-trusted-cert",
      "-r",
      "trustRoot",
      "-p",
      "ssl",
      "-k",
      join(userHome, "Library", "Keychains", "login.keychain-db"),
      join(home, "certs", "authority.crt"),
    ]);
    // Never the system's keychain, and never with sudo.
    expect(runs.flat().join(" ")).not.toMatch(/System\.keychain|sudo/);
  });

  it("on a Mac, says nothing changed when the user turns the Mac's dialog down", async () => {
    await withCertificate();
    const { exec } = fakeExec(1);
    expect(await trustHere(home, { platform: "darwin", exec, userHome })).toEqual({
      ok: false,
      message: "The Mac didn't trust it; nothing changed.",
    });
  });

  it("on a Mac, takes it out of the trust settings and the keychain again", async () => {
    const authority = await withCertificate();
    const { exec, runs } = fakeExec(0, 0);
    expect((await untrustHere(home, { platform: "darwin", exec, userHome })).ok).toBe(true);
    expect(runs[0]).toEqual([
      "security",
      "remove-trusted-cert",
      join(home, "certs", "authority.crt"),
    ]);
    expect(runs[1]?.slice(0, 3)).toEqual(["security", "delete-certificate", "-Z"]);
    expect(runs[1]?.[3]).toBe(authority.fingerprint.replaceAll(":", ""));
  });

  it("on Windows, uses the user's own store of authorities", async () => {
    const authority = await withCertificate();
    const { exec, runs } = fakeExec(1, 0);
    expect(await trustState(home, { platform: "win32", exec, userHome })).toBe("not trusted");
    expect(runs[0]).toEqual(["certutil", "-user", "-verifystore", "Root", authority.serialNumber]);
    expect((await trustHere(home, { platform: "win32", exec, userHome })).ok).toBe(true);
    expect(runs[1]).toEqual([
      "certutil",
      "-user",
      "-addstore",
      "Root",
      join(home, "certs", "authority.crt"),
    ]);
  });

  it("on Linux, uses Chrome's certificate store when there is one, and says where the file is otherwise", async () => {
    const authority = await withCertificate();
    const { exec, runs } = fakeExec();
    const none = await trustHere(home, { platform: "linux", exec, userHome });
    expect(none.ok).toBe(false);
    expect(none.message).toContain(join(home, "certs", "authority.crt"));
    expect(runs).toEqual([]);

    await mkdir(join(userHome, ".pki", "nssdb"), { recursive: true });
    expect((await trustHere(home, { platform: "linux", exec, userHome })).ok).toBe(true);
    expect(runs[0]).toEqual([
      "certutil",
      "-d",
      `sql:${join(userHome, ".pki", "nssdb")}`,
      "-A",
      "-t",
      "C,,",
      "-n",
      authority.subject.slice(3),
      "-i",
      join(home, "certs", "authority.crt"),
    ]);
  });

  it("serves the console over HTTPS where every browser trusts the certificate, not on Linux", async () => {
    await withCertificate();
    await mkdir(join(userHome, ".pki", "nssdb"), { recursive: true });
    const { exec } = fakeExec();
    expect(await consoleOverHttps(home, { platform: "darwin", exec, userHome })).toBe(true);
    expect(await consoleOverHttps(home, { platform: "win32", exec, userHome })).toBe(true);
    expect(
      await consoleOverHttps(home, { platform: "darwin", exec: fakeExec(1).exec, userHome }),
    ).toBe(false);
    // Chrome's store trusts it, but Firefox, the usual browser on Linux, keeps its own and would
    // warn about the console's link.
    expect(await consoleOverHttps(home, { platform: "linux", exec, userHome })).toBe(false);
  });

  it("doesn't know when the computer's own tool can't run", async () => {
    await withCertificate();
    for (const platform of ["darwin", "win32"] as const) {
      expect(await trustState(home, { platform, exec: fakeExec(null).exec, userHome })).toBe(
        "unknown",
      );
    }
    // Linux without Chrome's store: nothing to ask.
    const { exec, runs } = fakeExec();
    expect(await trustState(home, { platform: "linux", exec, userHome })).toBe("unknown");
    expect(runs).toEqual([]);
  });

  it("on Linux, asks Chrome's store for the authority by its name", async () => {
    const authority = await withCertificate();
    await mkdir(join(userHome, ".pki", "nssdb"), { recursive: true });
    const { exec, runs } = fakeExec(0, 255);
    expect(await trustState(home, { platform: "linux", exec, userHome })).toBe("trusted");
    expect(runs[0]).toEqual([
      "certutil",
      "-d",
      `sql:${join(userHome, ".pki", "nssdb")}`,
      "-L",
      "-n",
      authority.subject.slice(3),
    ]);
    expect(await trustState(home, { platform: "linux", exec, userHome })).toBe("not trusted");
  });

  it("on Windows, takes it out of the user's store, and says when Windows kept it", async () => {
    const authority = await withCertificate();
    const { exec, runs } = fakeExec(0, 1);
    expect(await untrustHere(home, { platform: "win32", exec, userHome })).toEqual({
      ok: true,
      message: "This computer no longer trusts Varys's certificate.",
    });
    expect(runs[0]).toEqual(["certutil", "-user", "-delstore", "Root", authority.serialNumber]);
    expect(await untrustHere(home, { platform: "win32", exec, userHome })).toEqual({
      ok: false,
      message: "Windows kept trusting it; nothing changed.",
    });
  });

  it("on Linux, takes it out of Chrome's store, or says where to remove it", async () => {
    const authority = await withCertificate();
    const { exec, runs } = fakeExec();
    expect((await untrustHere(home, { platform: "linux", exec, userHome })).ok).toBe(false);
    expect(runs).toEqual([]);
    await mkdir(join(userHome, ".pki", "nssdb"), { recursive: true });
    expect(await untrustHere(home, { platform: "linux", exec, userHome })).toEqual({
      ok: true,
      message: "Chrome on this computer no longer trusts it.",
    });
    expect(runs[0]).toEqual([
      "certutil",
      "-d",
      `sql:${join(userHome, ".pki", "nssdb")}`,
      "-D",
      "-n",
      authority.subject.slice(3),
    ]);
  });

  it("has nothing to take out before Varys made its certificate", async () => {
    const { exec, runs } = fakeExec();
    expect(await untrustHere(home, { platform: "darwin", exec, userHome })).toEqual({
      ok: true,
      message: "Varys has no certificate yet.",
    });
    expect(runs).toEqual([]);
  });

  it("tells a phone where to get it, what to tap, and how to check it is Varys's", async () => {
    const authority = await withCertificate();
    const steps = phoneSteps("https://192.168.1.50:8443/varys.crt", authority).join("\n");
    expect(steps).toContain(
      "Open https://192.168.1.50:8443/varys.crt in Safari, go past the warning",
    );
    expect(steps).toContain("Certificate Trust Settings");
    expect(steps).toContain("CA certificate");
    expect(steps).toContain(authority.fingerprint256.slice(0, 23));
    expect(await readAuthority(home)).toBeDefined();
  });
});

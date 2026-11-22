import { X509Certificate } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandContext } from "../../src/cli/command.js";
import { trust } from "../../src/cli/commands/trust.js";
import type { ControlClient } from "../../src/control/control-client.js";
import { varysPaths } from "../../src/core/paths.js";
import { loadOrCreateCertificate } from "../../src/server/certificate.js";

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

describe("varys trust", () => {
  function context(interactive: boolean) {
    const out: string[] = [];
    const err: string[] = [];
    const client = {
      async watch(onState: (state: { consoleUrl?: string }) => void) {
        onState({ consoleUrl: "http://localhost:9443/console/" });
      },
    } as unknown as ControlClient;
    const value: CommandContext = {
      output: { out: (line) => out.push(line), err: (line) => err.push(line) },
      paths: varysPaths({ VARYS_HOME: home }),
      client,
      env: {},
      readStdin: async () => "",
      interactive,
    };
    return { value, out, err };
  }

  it("asks first, trusts it here, and lists the phone's steps at the running Varys's port", async () => {
    await withCertificate();
    const { exec, runs } = fakeExec(1, 0);
    const asked: string[] = [];
    const { value, out } = context(true);
    const code = await trust(value, {
      remove: false,
      yes: false,
      tools: { platform: "darwin", exec, userHome },
      confirm: async (question) => {
        asked.push(question);
        return true;
      },
      addresses: () => ["192.168.1.50"],
    });
    expect(code).toBe(0);
    expect(asked).toEqual([
      "Trust Varys's certificate on this Mac, so its pages open without a warning? The Mac asks for your password.",
    ]);
    expect(runs[1]?.[1]).toBe("add-trusted-cert");
    expect(out.join("\n")).toContain("This Mac trusts Varys's certificate.");
    expect(out.join("\n")).toContain("https://192.168.1.50:9443/varys.crt");
  });

  it("changes nothing when the user says no", async () => {
    await withCertificate();
    const { exec, runs } = fakeExec(1);
    const { value, out } = context(true);
    await trust(value, {
      remove: false,
      yes: false,
      tools: { platform: "darwin", exec, userHome },
      confirm: async () => false,
      addresses: () => [],
    });
    expect(runs).toHaveLength(1);
    expect(out.join("\n")).toContain("doesn't trust it yet");
  });

  it("doesn't ask again once this computer trusts it", async () => {
    await withCertificate();
    const { exec, runs } = fakeExec(0);
    const { value, out } = context(true);
    await trust(value, {
      remove: false,
      yes: false,
      tools: { platform: "darwin", exec, userHome },
      confirm: async () => {
        throw new Error("asked");
      },
      addresses: () => [],
    });
    expect(runs).toHaveLength(1);
    expect(out[0]).toBe("✓ This Mac trusts Varys's certificate.");
  });

  it("says to start Varys first when there is no certificate yet", async () => {
    const { value, err } = context(true);
    expect(await trust(value, { remove: false, yes: true })).toBe(1);
    expect(err.join("\n")).toContain("varys start");
  });
});

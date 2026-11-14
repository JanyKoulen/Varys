import { describe, expect, it } from "vitest";
import {
  createScreen,
  parseAppPids,
  parseFrontPid,
  parseIdleNs,
  parseParents,
  runsIn,
} from "../../src/sensors/screen.js";

// A Mac with Terminal (500) and the Claude app (600) open. Claude Code (900) runs in Terminal
// under a shell; another (950) in the Claude app; a third (990) in a tmux server outside apps.
const ps = `
    1     0
  500     1
  600     1
  700   500
  710   700
  900   710
  950   600
  980     1
  990   980
`;
const list = `
 1) "Terminal" ASN:0x0-0x1d01d:
    bundleID="com.apple.Terminal"
    pid = 500 type="Foreground" flavor=3 Version="455"
 2) "Claude" ASN:0x0-0x2e02e:
    bundleID="com.anthropic.claudefordesktop"
    pid = 600 type="Foreground" flavor=3 Version="1.0"
`;

function mac(front: { asn: string; pid: number } | undefined, idleNs = 12_000_000_000) {
  const calls: string[] = [];
  const screen = createScreen(async (command, args) => {
    calls.push([command, ...args].join(" "));
    if (command === "lsappinfo" && args[0] === "front") {
      if (front === undefined) throw new Error("no front app");
      return `${front.asn}\n`;
    }
    if (command === "lsappinfo" && args[0] === "info") return `"pid"=${front?.pid}\n`;
    if (command === "lsappinfo" && args[0] === "list") return list;
    if (command === "ps") return ps;
    if (command === "ioreg") return `    | |   "HIDIdleTime" = ${idleNs}\n`;
    throw new Error(`unexpected ${command}`);
  }, "darwin");
  return { screen, calls };
}

describe("screen", () => {
  it("reads the macOS tools' output", () => {
    expect(parseParents(ps).get(900)).toBe(710);
    expect([...parseAppPids(list)]).toEqual([500, 600]);
    expect(parseFrontPid('"pid"=413\n')).toBe(413);
    expect(parseFrontPid("")).toBeUndefined();
    expect(parseIdleNs('"HIDIdleTime" = 5000000000')).toBe(5_000_000_000);
  });

  it("finds the app a process runs in, up its parents", () => {
    const parents = parseParents(ps);
    const apps = parseAppPids(list);
    expect(runsIn(900, 500, apps, parents)).toBe(true);
    // Under the Claude app, which isn't in front.
    expect(runsIn(950, 500, apps, parents)).toBe(false);
    // Outside every app: Varys can't tell.
    expect(runsIn(990, 500, apps, parents)).toBeUndefined();
  });

  it("says whether a chat's app is in front on a Mac", async () => {
    const terminal = mac({ asn: "ASN:0x0-0x1d01d:", pid: 500 });
    expect(await terminal.screen.inFront(900)).toBe(true);
    expect(await terminal.screen.inFront(950)).toBe(false);
    expect(terminal.calls).toContain("lsappinfo info -only pid ASN:0x0-0x1d01d:");

    const claude = mac({ asn: "ASN:0x0-0x2e02e:", pid: 600 });
    expect(await claude.screen.inFront(950)).toBe(true);
    expect(await claude.screen.inFront(900)).toBe(false);
  });

  it("can't tell when the tools fail, or on another system", async () => {
    expect(await mac(undefined).screen.inFront(900)).toBeUndefined();
    const linux = createScreen(async () => {
      throw new Error("never asked");
    }, "linux");
    expect(await linux.inFront(900)).toBeUndefined();
    expect(await linux.idleMs()).toBeUndefined();
  });

  it("says how long the keyboard and mouse have been still", async () => {
    expect(await mac(undefined, 12_000_000_000).screen.idleMs()).toBe(12_000);
  });
});

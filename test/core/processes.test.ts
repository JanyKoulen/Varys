import { describe, expect, it } from "vitest";
import {
  lineage,
  parseProcessTable,
  processAlive,
  processTable,
  runsUnder,
} from "../../src/core/processes.js";

const table = parseProcessTable(`
    1     0 /sbin/launchd
  500     1 /bin/zsh -l
  600   500 node /usr/local/bin/varys start
  610   600 /bin/sh -c claude -p hello
  620   610 claude -p hello
  700   500 claude
`);

describe("the process table", () => {
  it("reads each process's parent and command line", () => {
    expect(table.get(610)).toEqual({ ppid: 600, command: "/bin/sh -c claude -p hello" });
    expect(table.size).toBe(6);
  });

  it("walks up from a process to init, as far as it may", () => {
    expect([...lineage(table, 620, 10)]).toEqual([620, 610, 600, 500]);
    expect([...lineage(table, 620, 2)]).toEqual([620, 610]);
    // One the table doesn't hold is the end of the line.
    expect([...lineage(table, 12345, 10)]).toEqual([12345]);
  });

  it("knows whether a process runs under another", () => {
    expect(runsUnder(table, 620, 600)).toBe(true);
    expect(runsUnder(table, 700, 600)).toBe(false);
    expect(runsUnder(table, 600, 600)).toBe(false);
    expect(runsUnder(table, 77, 600)).toBe(false);
    // Under init itself: Varys may be the first process in a container.
    expect(runsUnder(table, 620, 1)).toBe(true);
  });

  it.skipIf(process.platform === "win32")("reads this computer's own processes", async () => {
    const rows = await processTable();
    expect(rows?.get(process.pid)?.ppid).toBe(process.ppid);
    const stopped = new AbortController();
    stopped.abort();
    expect(await processTable(stopped.signal)).toBeUndefined();
  });

  it("tells a running process from one that is gone", () => {
    expect(processAlive(process.pid)).toBe(true);
    // Above any process id the system hands out.
    expect(processAlive(2 ** 30)).toBe(false);
  });
});

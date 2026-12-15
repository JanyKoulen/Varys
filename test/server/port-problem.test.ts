import { createServer } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { portProblem } from "../../src/server/port-problem.js";
import { startTestServer } from "./helpers.js";

function systemError(code: string): Error {
  return Object.assign(new Error(`listen ${code}`), { code });
}

describe("when Varys can't open its port", () => {
  it("says another program has it, how to find that program and how to use another port", async () => {
    const other = createServer();
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    const address = other.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    try {
      const started = startTestServer({ port });
      await expect(started).rejects.toThrow(`Another program already uses port ${port}`);
      const finder = process.platform === "win32" ? "netstat -ano" : `lsof -i :${port}`;
      await expect(started).rejects.toThrow(finder);
      await expect(started).rejects.toThrow("`varys start --port 8444`");
    } finally {
      other.close();
    }
  });

  it("stops what it started, so nothing goes on looking for devices", async () => {
    const other = createServer();
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    const address = other.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    // Only the repeating timers, which a search for devices runs on, are counted.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await expect(startTestServer({ port })).rejects.toThrow("Another program already uses port");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      other.close();
    }
  });

  it("keeps Node's error as the cause, for the trace", () => {
    const error = systemError("EADDRINUSE");
    expect(portProblem(error, 8443)?.cause).toBe(error);
  });

  it("names the Windows way to find the program on Windows", () => {
    expect(portProblem(systemError("EADDRINUSE"), 8443, "win32")?.message).toContain(
      "`netstat -ano | findstr :8443`",
    );
  });

  it("suggests a free port other than the one asked for", () => {
    expect(portProblem(systemError("EADDRINUSE"), 8444)?.message).toContain("--port 8445");
  });

  it("says a port below 1024 needs administrator rights", () => {
    expect(portProblem(systemError("EACCES"), 80)?.message).toContain(
      "ports below 1024 need administrator rights",
    );
  });

  it("leaves any other error as it was", () => {
    expect(portProblem(systemError("EACCES"), 8443)).toBeUndefined();
    expect(portProblem(new Error("something else"), 8443)).toBeUndefined();
  });
});

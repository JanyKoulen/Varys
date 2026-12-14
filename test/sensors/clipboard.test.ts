import { describe, expect, it } from "vitest";
import {
  copiers,
  copyToClipboard,
  type RunCopier,
  windowsCopyScript,
} from "../../src/sensors/clipboard.js";

function missing(): Error {
  return Object.assign(new Error("spawn xclip ENOENT"), { code: "ENOENT" });
}

describe("copyToClipboard", () => {
  it("copies with pbcopy on a Mac, reading the text as UTF-8", async () => {
    const ran: [string, string, string | undefined][] = [];
    const run: RunCopier = async (copier, text) => {
      ran.push([copier.program, text, copier.env?.LANG]);
    };
    await copyToClipboard("Café", { platform: "darwin", env: {}, run });
    expect(ran).toEqual([["pbcopy", "Café", "en_US.UTF-8"]]);
  });

  it("tries the next program on Linux when one isn't installed", async () => {
    const tried: string[] = [];
    const run: RunCopier = async (copier) => {
      tried.push(copier.program);
      if (copier.program === "xclip") throw missing();
    };
    await copyToClipboard("text", { platform: "linux", env: { DISPLAY: ":0" }, run });
    expect(tried).toEqual(["xclip", "xsel"]);
  });

  it("uses wl-copy first on Wayland", () => {
    const programs = copiers("linux", { WAYLAND_DISPLAY: "wayland-0" }).map((c) => c.program);
    expect(programs).toEqual(["wl-copy", "xclip", "xsel"]);
  });

  it("says what to install when none is", async () => {
    const run: RunCopier = async () => {
      throw missing();
    };
    await expect(
      copyToClipboard("text", { platform: "linux", env: {}, run }),
    ).rejects.toMatchObject({
      code: "unsupported",
      message: expect.stringMatching(/xclip or xsel/),
    });
  });

  it("says when copying failed", async () => {
    const run: RunCopier = async () => {
      throw new Error("pbcopy exited with code 1");
    };
    await expect(copyToClipboard("text", { platform: "darwin", run })).rejects.toMatchObject({
      code: "failed",
    });
  });

  it("copies with Windows PowerShell, which reads the text as UTF-8 bytes", async () => {
    const ran: [string, string[], string][] = [];
    const run: RunCopier = async (copier, text) => {
      ran.push([copier.program, copier.args, text]);
    };
    await copyToClipboard("Café", { platform: "win32", env: {}, run });
    expect(ran).toEqual([
      [
        "powershell.exe",
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", windowsCopyScript],
        "Café",
      ],
    ]);
    expect(windowsCopyScript).toContain("[Text.Encoding]::UTF8.GetString");
  });

  it("says so where there is no way to copy yet", async () => {
    await expect(copyToClipboard("text", { platform: "freebsd" })).rejects.toMatchObject({
      code: "unsupported",
    });
  });
});

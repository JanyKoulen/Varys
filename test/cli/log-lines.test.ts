import { describe, expect, it } from "vitest";
import { coloured } from "../../src/cli/commands/start.js";
import { paintLogLine } from "../../src/cli/view/log-lines.js";
import type { Paint } from "../../src/cli/view/text.js";

/** Shows each painted piece as [tone:text], or [tone!:text] when bold. */
const tag: Paint = (text, tone, bold) => (text === "" ? "" : `[${tone}${bold ? "!" : ""}:${text}]`);

describe("paintLogLine", () => {
  it("dims the time and makes what you said stand out", () => {
    expect(paintLogLine('21:40:44  Mac speakers and mic heard: "play Ella Langley"', tag)).toBe(
      '[faint:21:40:44]  [listen:Mac speakers and mic heard: ][ink!:"play Ella Langley"]',
    );
  });

  it("colours what Varys said as its voice", () => {
    expect(paintLogLine('21:41:08  Varys: "Playing it now." on desk', tag)).toBe(
      '[faint:21:41:08]  [speak!:Varys: ][speak:"Playing it now."][quiet: on desk]',
    );
  });

  it("gives an agent's steps its own colour, with the seconds faint", () => {
    const line = paintLogLine("21:40:47  agent +2.8s first tool ToolSearch: spotify", tag);
    expect(line).toMatch(/^\[faint:21:40:47\] {2}\[agent\d!:agent\] \[faint:\+2\.8s\] \[work:/);
  });

  it("says how an agent's run ended, green when it answered and red when it failed", () => {
    expect(paintLogLine("21:41:00  claude-code answered after 15.5s", tag)).toContain(
      "[good!:answered][quiet: after 15.5s]",
    );
    expect(paintLogLine("21:41:00  claude-code failed after 3.0s", tag)).toContain("[bad!:failed]");
  });

  it("colours a device's state by what it is doing", () => {
    expect(paintLogLine("21:41:00  Mac speakers and mic is speaking", tag)).toBe(
      "[faint:21:41:00]  [faint:Mac speakers and mic is ][speak:speaking]",
    );
  });

  it("puts what is off in red and dims the server's notes", () => {
    expect(paintLogLine("  ! No camera answered", tag)).toBe("  [bad!:!][bad: No camera answered]");
    expect(paintLogLine("  server: lost audio 2 times", tag)).toBe(
      "[faint:  server: lost audio 2 times]",
    );
  });

  it("shows the banner's labels in the brand colour and an off sense in red", () => {
    expect(paintLogLine("Varys is running.", tag)).toBe("[brand!:Varys is running.]");
    expect(paintLogLine("  Sees:     off", tag)).toBe("  [brand:Sees:]     [bad:off]");
  });

  it("takes out control codes an agent's words could carry", () => {
    const line = paintLogLine(
      "21:40:55  agent +10.2s tool Bash: \x1b]52;c;aGk=\x07echo \x1b[2Jhi",
      tag,
    );
    expect(line).not.toContain("\x1b");
    expect(line).toContain("echo hi");
  });
});

describe("coloured", () => {
  const output = () => {
    const lines: string[] = [];
    return { lines, output: { out: (line: string) => lines.push(line), err: () => {} } };
  };

  it("colours lines in a terminal that shows colour", () => {
    const { lines, output: base } = output();
    const tty = { isTTY: true, getColorDepth: () => 8 };
    coloured(base, {}, tty).out("Varys is running.");
    expect(lines[0]).toContain("\x1b[");
    expect(lines[0]).toContain("Varys is running.");
  });

  it("leaves lines as they are when piped or with NO_COLOR", () => {
    const { lines, output: base } = output();
    const pipe = { isTTY: false };
    const tty = { isTTY: true, getColorDepth: () => 24 };
    coloured(base, {}, pipe).out("Varys is running.");
    coloured(base, { NO_COLOR: "1" }, tty).out("Varys is running.");
    expect(lines).toEqual(["Varys is running.", "Varys is running."]);
  });
});

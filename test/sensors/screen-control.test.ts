import { describe, expect, it } from "vitest";
import {
  createScreenControl,
  type ElementList,
  elementLine,
  frontLine,
  matchElements,
  parseKeys,
  type ScreenElement,
  ScreenError,
  type ScreenHands,
  screenStepSchema,
} from "../../src/sensors/screen-control.js";

const mail: ScreenElement[] = [
  { role: "AXButton", name: "Send" },
  { role: "AXButton", name: "Send Later" },
  { role: "AXTextField", name: "To", value: "alex@example.com", focused: true },
  { role: "AXLink", name: "Downloads folder" },
  { role: "AXButton", name: "Archive", disabled: true },
  { role: "AXButton", name: "Archive all" },
  { role: "AXRow", name: "Weekly report from Sam" },
];

function fakeHands(elements: ScreenElement[] = mail): {
  hands: ScreenHands;
  calls: unknown[][];
} {
  const calls: unknown[][] = [];
  const list: ElementList = {
    app: "Mail",
    window: "New Message",
    focused: "To",
    elements,
    more: false,
  };
  return {
    calls,
    hands: {
      front: async () => ({ app: "Mail", window: "New Message" }),
      elements: async (max) => {
        calls.push(["elements", max]);
        return list;
      },
      press: async (index) => {
        calls.push(["press", index]);
        return elements[index - 1]?.role === "AXTextField" ? "focused" : "pressed";
      },
      scroll: async (x, y, index) => {
        calls.push(["scroll", x, y, index]);
      },
      keys: async (key, mods, times) => {
        calls.push(["keys", key, mods, times]);
      },
      type: async (text) => {
        calls.push(["type", text]);
      },
      activate: async (app) => {
        calls.push(["activate", app]);
        return app === "safari" ? "Safari" : undefined;
      },
      open: async (target, kind) => {
        calls.push(["open", target, kind]);
      },
      copy: async (text) => {
        calls.push(["copy", text]);
      },
      close() {},
    },
  };
}

describe("matchElements", () => {
  it("prefers the same words over words that start or hold them", () => {
    expect(matchElements(mail, "send")).toEqual([0]);
    expect(matchElements(mail, "Send later")).toEqual([1]);
  });

  it("finds words inside a longer name, and what a field holds", () => {
    expect(matchElements(mail, "downloads")).toEqual([3]);
    expect(matchElements(mail, "report")).toEqual([6]);
    expect(matchElements(mail, "alex")).toEqual([2]);
  });

  it("prefers what is switched on", () => {
    expect(matchElements(mail, "archive")).toEqual([4]);
    const both: ScreenElement[] = [
      { role: "AXButton", name: "Archive", disabled: true },
      { role: "AXButton", name: "Archive" },
    ];
    expect(matchElements(both, "archive")).toEqual([1]);
  });

  it("gives back every equally good match", () => {
    const two: ScreenElement[] = [
      { role: "AXButton", name: "Reply" },
      { role: "AXButton", name: "reply" },
    ];
    expect(matchElements(two, "Reply")).toEqual([0, 1]);
  });

  it("ignores letter case, accents and punctuation, and finds nothing for nothing", () => {
    expect(matchElements([{ role: "AXButton", name: "Öppna…" }], "oppna")).toEqual([0]);
    expect(matchElements(mail, "  ")).toEqual([]);
    expect(matchElements(mail, "delete")).toEqual([]);
  });
});

describe("parseKeys", () => {
  it("splits a shortcut into its key and modifiers", () => {
    expect(parseKeys("cmd+shift+T")).toEqual({ key: "T", mods: ["cmd", "shift"] });
    expect(parseKeys("pagedown")).toEqual({ key: "pagedown", mods: [] });
    expect(parseKeys("Cmd + L")).toEqual({ key: "L", mods: ["cmd"] });
  });

  it("knows each modifier by the words said for it, on every computer", () => {
    expect(parseKeys("command+option+t").mods).toEqual(["cmd", "alt"]);
    expect(parseKeys("Control+Opt+Shift+x").mods).toEqual(["ctrl", "alt", "shift"]);
    expect(parseKeys("win+meta+super+d").mods).toEqual(["super", "super", "super"]);
    expect(parseKeys("fn+left").mods).toEqual(["fn"]);
    expect(() => parseKeys("hyper+a")).toThrow(
      "Unknown modifier hyper: use cmd, ctrl, alt, shift, super or fn.",
    );
  });

  it("takes a plus as the key itself", () => {
    expect(parseKeys("cmd++")).toEqual({ key: "+", mods: ["cmd"] });
    expect(parseKeys("+")).toEqual({ key: "+", mods: [] });
  });
});

describe("lines", () => {
  it("names an element by its role and words, with what it holds", () => {
    expect(elementLine(mail[2] as ScreenElement, 3)).toBe(
      '3 text field "To" = "alex@example.com" (cursor)',
    );
    expect(elementLine(mail[4] as ScreenElement, 5)).toBe('5 button "Archive" (off)');
    expect(elementLine({ role: "AXGroup" }, 9)).toBe("9 group");
  });

  it("names what is in front", () => {
    expect(frontLine({ app: "Safari", window: "News", focused: "Address" })).toBe(
      'Safari, window "News", cursor in "Address"',
    );
    expect(frontLine({})).toBe("Nothing is in front");
  });
});

describe("screenStepSchema", () => {
  it("takes one thing per step", () => {
    expect(screenStepSchema.safeParse({ scroll: "down", pages: 2 }).success).toBe(true);
    expect(screenStepSchema.safeParse({ press: 3 }).success).toBe(true);
    expect(screenStepSchema.safeParse({ press: "Send", keys: "return" }).success).toBe(false);
    expect(screenStepSchema.safeParse({ pages: 2 }).success).toBe(false);
    expect(screenStepSchema.safeParse({}).success).toBe(false);
  });

  it("refuses an app or a link that would read as an option", () => {
    expect(screenStepSchema.safeParse({ app: "--args" }).success).toBe(false);
    expect(screenStepSchema.safeParse({ open: " --stdout=/tmp/x" }).success).toBe(false);
    expect(screenStepSchema.safeParse({ open: "-a" }).success).toBe(false);
    expect(screenStepSchema.safeParse({ app: "Mail" }).success).toBe(true);
    expect(screenStepSchema.safeParse({ open: "./-notes.txt" }).success).toBe(true);
    expect(screenStepSchema.safeParse({ open: "https://example.com/a-b" }).success).toBe(true);
  });
});

describe("createScreenControl", () => {
  it("presses what the words name, from a fresh list", async () => {
    const { hands, calls } = fakeHands();
    const said = await createScreenControl(hands).run([{ press: "send" }]);
    expect(calls).toEqual([
      ["elements", 120],
      ["press", 1],
    ]);
    expect(said).toBe('Pressed button "Send".\nNow: Mail, window "New Message".');
  });

  it("says when a field got the cursor", async () => {
    const { hands } = fakeHands();
    const said = await createScreenControl(hands).run([{ press: "To" }]);
    expect(said).toMatch(/^Put the cursor in text field "To"/);
  });

  it("lists the choices when the words fit several things, and stops there", async () => {
    const two: ScreenElement[] = [
      { role: "AXButton", name: "Reply" },
      { role: "AXLink", name: "Reply" },
    ];
    const { hands, calls } = fakeHands(two);
    const said = await createScreenControl(hands).run([{ press: "reply" }, { keys: "return" }]);
    expect(said).toContain('Several things match "reply"');
    expect(said).toContain('1 button "Reply"');
    expect(said).toContain('2 link "Reply"');
    expect(said).toContain("Step 1 failed, so the rest weren't done.");
    expect(calls.some((call) => call[0] === "keys")).toBe(false);
  });

  it("shows what is there when nothing fits the words", async () => {
    const { hands } = fakeHands();
    const said = await createScreenControl(hands).run([{ press: "Delete" }]);
    expect(said).toContain('Nothing named "Delete" shows in the front window.');
    expect(said).toContain('1 button "Send"');
  });

  it("presses by number only after a list", async () => {
    const { hands, calls } = fakeHands();
    const control = createScreenControl(hands);
    expect(await control.run([{ press: 4 }])).toBe("There is no list yet: list first.");
    const listed = await control.run([{ list: true }]);
    expect(listed.split("\n")[0]).toBe(
      'Mail, window "New Message", cursor in "To". Numbers last until the next list:',
    );
    expect(listed).toContain('4 link "Downloads folder"');
    await control.run([{ press: 4 }]);
    expect(calls.at(-1)).toEqual(["press", 4]);
  });

  it("forgets the numbers once a key or an app may have changed the screen", async () => {
    const { hands } = fakeHands();
    const control = createScreenControl(hands);
    await control.run([{ list: true }]);
    await control.run([{ keys: "cmd+[" }]);
    expect(await control.run([{ press: 2 }])).toBe("There is no list yet: list first.");
  });

  it("does runs asked for at once one after another, and keeps their lists apart", async () => {
    const { hands, calls } = fakeHands();
    let release: () => void = () => {};
    const slowType = hands.type;
    hands.type = async (text) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      await slowType(text);
    };
    let clock = 1000;
    const control = createScreenControl(hands, { now: () => clock });
    const first = control.run([{ list: true }, { type: "hi" }]);
    const second = control.run([{ press: 4 }]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The second waits: nothing of it is done while the first types.
    expect(calls).toEqual([["elements", 120]]);
    expect(control.ownInput(1500)).toBe(true);
    clock = 2000;
    release();
    await first;
    // The first agent's numbers aren't the second's to press.
    expect(await second).toBe("There is no list yet: list first.");
    expect(calls.at(-1)).toEqual(["type", "hi"]);
    expect(control.movedSince(2000)).toBe(true);
    // Once runs no longer overlap, a list's numbers last to the next run again.
    await control.run([{ list: true }]);
    await control.run([{ press: 4 }]);
    expect(calls.at(-1)).toEqual(["press", 4]);
  });

  it("tells Varys's own input from the user's", async () => {
    const { hands } = fakeHands();
    let clock = 10_000;
    const control = createScreenControl(hands, { now: () => clock });
    expect(control.ownInput(9000)).toBe(false);
    expect(control.movedSince(0)).toBe(false);
    await control.run([{ keys: "space" }]);
    // A key let go just after the run ended is still its own; later input is the user's.
    expect(control.ownInput(11_000)).toBe(true);
    clock = 20_000;
    expect(control.ownInput(19_000)).toBe(false);
    expect(control.movedSince(10_000)).toBe(true);
    expect(control.movedSince(10_001)).toBe(false);
  });

  it("goes on with the next run after one throws", async () => {
    const { hands } = fakeHands();
    hands.keys = async () => {
      throw new ScreenError("untrusted", "not allowed");
    };
    const control = createScreenControl(hands);
    const refused = control.run([{ keys: "a" }]);
    const next = control.run([{ type: "a" }]);
    await expect(refused).rejects.toThrow("not allowed");
    expect(await next).toContain("Typed 1 characters.");
  });

  it("does several moves in order in one call", async () => {
    const { hands, calls } = fakeHands();
    const said = await createScreenControl(hands).run([
      { app: "safari" },
      { keys: "cmd+l" },
      { type: "example.com\n" },
      { scroll: "down", pages: 2 },
      { keys: "down", repeat: 3 },
    ]);
    expect(calls).toEqual([
      ["activate", "safari"],
      ["keys", "l", ["cmd"], 1],
      ["type", "example.com\n"],
      ["scroll", 0, -2, undefined],
      ["keys", "down", [], 3],
    ]);
    expect(said.split("\n")).toEqual([
      "Switched to Safari.",
      "Pressed cmd+l.",
      "Typed 12 characters.",
      "Scrolled down 2 pages.",
      "Pressed down 3 times.",
      'Now: Mail, window "New Message".',
    ]);
  });

  it("scrolls up by default a page, and in a part named by its words", async () => {
    const { hands, calls } = fakeHands();
    const said = await createScreenControl(hands).run([{ scroll: "up", in: "Weekly report" }]);
    expect(calls.at(-1)).toEqual(["scroll", 0, 1, 7]);
    expect(said).toMatch(/^Scrolled up a page in row "Weekly report from Sam"\./);
  });

  it("opens an app that isn't running, and links and files", async () => {
    const { hands, calls } = fakeHands();
    await createScreenControl(hands).run([{ app: "Notes" }, { open: "https://example.com" }]);
    expect(calls).toEqual([
      ["activate", "Notes"],
      ["open", "Notes", "app"],
      ["open", "https://example.com", "other"],
    ]);
  });

  it("works in a named app behind the user's window, then back in the window in front", async () => {
    const { hands, calls } = fakeHands();
    hands.aim = async (app) => {
      calls.push(["aim", app]);
      return app === undefined ? undefined : "Player";
    };
    const screen = createScreenControl(hands);
    const said = await screen.run([{ press: "Send" }, { keys: "space" }], "player");
    expect(calls).toEqual([
      ["aim", "player"],
      ["elements", 120],
      ["press", 1],
      ["keys", "space", [], 1],
      ["aim", undefined],
    ]);
    expect(said).toMatch(/^In Player, behind the user's window:\nPressed button "Send"\./);
    // What is in front is still the user's own window.
    expect(said).toMatch(/Now: Mail, window "New Message"\.$/);
    // Numbers from the app behind mean nothing in the window in front.
    expect(await screen.run([{ press: 1 }])).toBe("There is no list yet: list first.");
  });

  it("starts an app that isn't running behind the user's window", async () => {
    const { hands, calls } = fakeHands();
    let started = false;
    hands.aim = async (app) => (app !== undefined && started ? "Player" : undefined);
    hands.open = async (target, kind, behind) => {
      calls.push(["open", target, kind, behind]);
      started = true;
    };
    const said = await createScreenControl(hands).run([{ keys: "space" }], "Player");
    expect(calls[0]).toEqual(["open", "Player", "app", true]);
    expect(said).toMatch(/^In Player, behind the user's window:\nPressed space\./);
  });

  it("brings nothing forward while working behind the user's window", async () => {
    const { hands, calls } = fakeHands();
    hands.aim = async (app) => app;
    hands.open = async (target, kind, behind) => {
      calls.push(["open", target, kind, behind]);
    };
    const screen = createScreenControl(hands);
    expect(await screen.run([{ open: "https://example.com" }], "Player")).toMatch(
      "Opened https://example.com behind the user's window.",
    );
    expect(calls).toEqual([["open", "https://example.com", "other", true]]);
    expect(await screen.run([{ app: "Player" }], "Player")).toMatch(
      "An app step brings an app forward",
    );
    expect(calls.some((call) => call[0] === "activate")).toBe(false);
  });

  it("puts the user's app back in front when the one behind came forward anyway", async () => {
    const { hands, calls } = fakeHands();
    let inFront = "Editor";
    hands.front = async () => ({ app: inFront });
    hands.aim = async (app) => app;
    hands.open = async () => {
      // Some apps bring themselves forward when told to play something.
      inFront = "Player";
    };
    hands.activate = async (app) => {
      calls.push(["activate", app]);
      inFront = app;
      return app;
    };
    const said = await createScreenControl(hands).run([{ open: "player:track:1" }], "Player");
    expect(calls).toEqual([["activate", "Editor"]]);
    expect(said).toMatch(/Player came forward, so Editor is back in front\.\nNow: Editor\.$/);
  });

  it("leaves an app the user switched to meanwhile in front", async () => {
    const { hands, calls } = fakeHands();
    let inFront = "Editor";
    hands.front = async () => ({ app: inFront });
    hands.aim = async (app) => app;
    hands.keys = async () => {
      inFront = "Browser";
    };
    hands.activate = async (app) => {
      calls.push(["activate", app]);
      return app;
    };
    expect(await createScreenControl(hands).run([{ keys: "space" }], "Player")).toMatch(
      /Now: Browser\.$/,
    );
    expect(calls).toEqual([]);
  });

  it("leaves the window in front alone when nothing came forward, or when asked to bring one", async () => {
    const { hands, calls } = fakeHands();
    hands.aim = async (app) => app;
    await createScreenControl(hands).run([{ keys: "space" }], "Player");
    await createScreenControl(hands).run([{ app: "safari" }]);
    expect(calls.filter((call) => call[0] === "activate")).toEqual([["activate", "safari"]]);
  });

  it("says so when this computer can't work behind the user's window", async () => {
    const { hands, calls } = fakeHands();
    await expect(createScreenControl(hands).run([{ keys: "space" }], "Player")).rejects.toThrow(
      /behind the user's window isn't available on this computer yet/,
    );
    expect(calls).toEqual([]);
  });

  it("throws when the computer can't act at all, so the user hears why", async () => {
    const { hands } = fakeHands();
    hands.keys = async () => {
      throw new ScreenError("untrusted", "macOS hasn't allowed Accessibility for Varys.");
    };
    await expect(createScreenControl(hands).run([{ keys: "space" }])).rejects.toMatchObject({
      code: "untrusted",
    });
  });

  it("puts text on the clipboard, also while working behind the user's window", async () => {
    const { hands, calls } = fakeHands();
    hands.aim = async (app) => (app === undefined ? undefined : "Mail");
    const control = createScreenControl(hands);
    expect(await control.run([{ copy: "Japchae" }])).toBe(
      'Put 7 characters on the clipboard.\nNow: Mail, window "New Message".',
    );
    await control.run([{ copy: "Lychee" }], "Mail");
    expect(calls).toEqual([
      ["copy", "Japchae"],
      ["copy", "Lychee"],
    ]);
  });

  it("says so when this computer can't copy", async () => {
    const { hands } = fakeHands();
    delete hands.copy;
    await expect(createScreenControl(hands).run([{ copy: "text" }])).rejects.toThrow(
      /Copying isn't available on this computer yet/,
    );
  });

  it("says so when this computer can't read the screen", async () => {
    const { hands } = fakeHands();
    delete hands.elements;
    delete hands.press;
    await expect(createScreenControl(hands).run([{ list: true }])).rejects.toThrow(
      /isn't available on this computer yet/,
    );
  });
});

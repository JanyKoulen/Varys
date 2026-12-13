import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  buildCli,
  noPseudoTerminal,
  openPseudoTerminal,
  type PseudoTerminal,
} from "./pseudo-terminal.js";

// `varys` alone, built and run in a real terminal with no Varys running, and keys pressed as a
// person presses them. Unit tests hand the view keys already decoded; here the terminal's raw
// mode, Node's key decoding and the process's exit are part of it.

const esc = "\x1b";
const ctrlC = "\x03";
/** What the view writes last: the cursor back, and the screen as it was before. */
const givenBack = "\x1b[?25h\x1b[?1049l";

describe.skipIf(noPseudoTerminal !== undefined)(
  `live view keys in a real terminal${noPseudoTerminal === undefined ? "" : ` (${noPseudoTerminal})`}`,
  // Each takes a second or two; the margin is for a busy machine.
  { timeout: 20_000 },
  () => {
    let cli: Awaited<ReturnType<typeof buildCli>> | undefined;
    const opened: { view: PseudoTerminal; home: string }[] = [];

    beforeAll(async () => {
      cli = await buildCli();
    }, 120_000);
    afterAll(() => cli?.remove());
    afterEach(async () => {
      for (const { view, home } of opened.splice(0)) {
        view.kill();
        await view.ended().catch(() => undefined);
        await rm(home, { recursive: true, force: true });
      }
    });

    /** The live view, in its own Varys folder, once it shows that Varys isn't running. */
    async function liveView(): Promise<PseudoTerminal> {
      if (cli === undefined) throw new Error("the command line wasn't built");
      const home = await mkdtemp(join(tmpdir(), "varys-view-"));
      // Set up before, so `varys` opens the view rather than the setup wizard.
      await writeFile(join(home, "config.json"), "{}\n");
      const env = Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !name.startsWith("VARYS_")),
      );
      const view = openPseudoTerminal([process.execPath, cli.main], {
        env: { ...env, HOME: home, VARYS_HOME: home, TERM: "xterm-256color" },
      });
      opened.push({ view, home });
      await view.waitFor("start Varys");
      return view;
    }

    it("asks on one Esc, and quits on the next", async () => {
      const view = await liveView();
      view.press(esc);
      await view.waitFor("esc again to quit");
      view.press(esc);
      expect(await view.ended()).toEqual({ how: "code 0", terminal: "cooked" });
      expect(view.written().endsWith(givenBack)).toBe(true);
    });

    it("quits on Esc pressed twice quickly, which the terminal sends as one", async () => {
      const view = await liveView();
      view.press(esc + esc);
      expect(await view.ended()).toEqual({ how: "code 0", terminal: "cooked" });
      expect(view.written().endsWith(givenBack)).toBe(true);
    });

    it("asks on q, and quits on the next", async () => {
      const view = await liveView();
      view.press("q");
      await view.waitFor("q again to quit");
      view.press("q");
      expect(await view.ended()).toEqual({ how: "code 0", terminal: "cooked" });
      expect(view.written().endsWith(givenBack)).toBe(true);
    });

    it("asks again when another key comes between", async () => {
      const view = await liveView();
      view.press(esc);
      const asked = await view.waitFor("esc again to quit");
      view.press("t");
      const themed = await view.waitFor("theme: ", asked);
      view.press(esc);
      await view.waitFor("esc again to quit", themed);
      view.press(ctrlC);
      expect(await view.ended()).toEqual({ how: "code 0", terminal: "cooked" });
    });

    it("quits at once on Ctrl+C", async () => {
      const view = await liveView();
      view.press(ctrlC);
      expect(await view.ended()).toEqual({ how: "code 0", terminal: "cooked" });
      expect(view.screen()).not.toContain("again to quit");
      expect(view.written().endsWith(givenBack)).toBe(true);
    });

    it("ends with the hang-up's code when its window closes", async () => {
      const view = await liveView();
      view.close();
      // 128 plus SIGHUP's 1: the view quit as it does on q, rather than being cut off.
      expect((await view.ended()).how).toBe("code 129");
    });
  },
);

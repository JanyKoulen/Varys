import { build } from "esbuild";
import { describe, expect, it } from "vitest";

// The pages load on phones, so what they share with the rest of Varys (the protocol files and
// the event names in core/events.ts) checks messages with zod/mini, which a bundle trims to the
// parts it uses. Plain zod brings all of itself along, about 450 KB.
describe.each(["console", "sensors"])("the %s page", (page) => {
  it("bundles zod/mini, not the whole of zod", async () => {
    const { metafile } = await build({
      entryPoints: [`src/${page}/page/main.ts`],
      bundle: true,
      format: "esm",
      platform: "browser",
      minify: true,
      write: false,
      metafile: true,
      outdir: "pages",
      logLevel: "silent",
    });
    const zodFiles = Object.keys(metafile.inputs).filter((input) => input.includes("/zod/"));
    expect(zodFiles.length).toBeGreaterThan(0);
    expect(zodFiles.filter((input) => input.includes("/zod/v4/classic/"))).toEqual([]);
  });
});

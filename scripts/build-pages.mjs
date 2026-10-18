import { copyFile, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { build } from "esbuild";

const sourceRoot = "src";
const outputRoot = join("dist", "pages");

const entries = await readdir(sourceRoot, { withFileTypes: true });
const pages = [];
for (const entry of entries) {
  if (!entry.isDirectory()) continue;
  const pageDir = join(sourceRoot, entry.name, "page");
  const files = await readdir(pageDir).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  if (files.includes("index.html")) pages.push({ name: entry.name, dir: pageDir });
}

for (const page of pages) {
  const outDir = join(outputRoot, page.name);
  await mkdir(outDir, { recursive: true });
  await build({
    entryPoints: [join(page.dir, "main.ts")],
    outfile: join(outDir, "main.js"),
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    minify: true,
    sourcemap: true,
    logLevel: "warning",
  });
  await copyFile(join(page.dir, "index.html"), join(outDir, "index.html"));
  console.log(`built ${outDir}`);
}

import type { TestProject } from "vitest/node";
import { installRealModels, realModelsDir } from "./models.js";

/** Downloads the models once, before any real test runs, and tells each test where they are. */
export default async function setup(project: TestProject): Promise<void> {
  const modelsDir = realModelsDir();
  await installRealModels(modelsDir, (line) => console.log(line));
  project.provide("modelsDir", modelsDir);
}

declare module "vitest" {
  export interface ProvidedContext {
    modelsDir: string;
  }
}

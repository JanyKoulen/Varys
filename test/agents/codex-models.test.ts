import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  accountCodexModels,
  checkCodexModel,
  codexVersionIn,
  codexVersionNeeded,
  pickCodexModel,
  type RunCodex,
  refusedModelIn,
  saysCodexIsOutdated,
  tryCodexTurn,
} from "../../src/agents/codex-models.js";

const fakeCodex = fileURLToPath(new URL("./fixtures/fake-codex.mjs", import.meta.url));

const catalog = (...models: { slug: string; visibility?: string }[]) =>
  JSON.stringify({ models: models.map((model) => ({ ...model, description: "…" })) });
const shipped = catalog({ slug: "sol" }, { slug: "luna" }, { slug: "hidden", visibility: "hide" });

/** Codex answering `debug models` with the account's catalog and `--bundled` with its own. */
function codex(account: { code: number | null; stdout: string }): RunCodex & { calls: string[][] } {
  const calls: string[][] = [];
  const run = async (args: string[]) => {
    calls.push(args);
    return args.includes("--bundled") ? { code: 0, stdout: shipped } : account;
  };
  return Object.assign(run, { calls });
}

describe("checkCodexModel", () => {
  it("finds a model the account's catalog lists, hidden ones too", async () => {
    const account = catalog({ slug: "luna" }, { slug: "hidden", visibility: "hide" });
    const run = codex({ code: 0, stdout: account });
    expect(await checkCodexModel("luna", run)).toEqual({ offered: true });
    expect(await checkCodexModel("hidden", run)).toEqual({ offered: true });
    expect(run.calls[0]).toEqual(["debug", "models"]);
  });

  it("says a model is not offered when the account's catalog leaves it out", async () => {
    const account = catalog({ slug: "sol" }, { slug: "terra" }, { slug: "x", visibility: "hide" });
    expect(await checkCodexModel("luna", codex({ code: 0, stdout: account }))).toEqual({
      offered: false,
      instead: ["sol", "terra"],
    });
  });

  it("can't tell from only the catalog Codex ships with", async () => {
    // Signed out, offline or another provider: Codex lists what it ships with.
    expect(await checkCodexModel("gpt-9", codex({ code: 0, stdout: shipped }))).toBeUndefined();
  });

  it("can't tell when Codex fails or prints something else", async () => {
    for (const answer of [
      { code: 2, stdout: "" },
      { code: null, stdout: "" },
      { code: 0, stdout: "error: unrecognized subcommand 'debug'" },
      { code: 0, stdout: '{"models":"none"}' },
    ]) {
      expect(await checkCodexModel("luna", codex(answer))).toBeUndefined();
    }
  });
});

describe("accountCodexModels", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "varys-codex-models-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("reads Codex's cache of the account's catalog when it lists what Codex ships with", async () => {
    // models_cache.json as Codex writes it: the account's catalog, with when and for whom.
    const cache = join(root, "models_cache.json");
    await writeFile(
      cache,
      JSON.stringify({
        fetched_at: "2026-12-10T10:00:00Z",
        etag: "W/1",
        client_version: "0.175.0",
        models: [{ slug: "sol", visibility: "list", priority: 1 }],
      }),
    );
    const run = codex({ code: 0, stdout: shipped });
    expect((await accountCodexModels(run, cache))?.map((model) => model.slug)).toEqual(["sol"]);
    expect(await accountCodexModels(run, join(root, "missing.json"))).toBeUndefined();
  });
});

describe("pickCodexModel", () => {
  const models = [
    { slug: "late", visibility: "list", priority: 9 },
    { slug: "secret", visibility: "hide", priority: 0 },
    { slug: "first", visibility: "list", priority: 1 },
    { slug: "second", priority: 2 },
  ];

  it("takes the first model Codex lists, in its own order, but the refused one", () => {
    expect(pickCodexModel(models, undefined)).toBe("first");
    expect(pickCodexModel(models, "first")).toBe("second");
    expect(pickCodexModel([{ slug: "secret", visibility: "hide" }], undefined)).toBeUndefined();
  });

  it("skips a model that needs a newer Codex than the one installed", () => {
    const newer = [
      { slug: "new", priority: 1, minimal_client_version: "0.180.0" },
      { slug: "old", priority: 2, minimal_client_version: "0.98.0" },
    ];
    expect(pickCodexModel(newer, undefined, "0.175.0")).toBe("old");
    expect(pickCodexModel(newer, undefined, "0.180.0")).toBe("new");
    // Unknown version: Codex is left to say.
    expect(pickCodexModel(newer, undefined)).toBe("new");
  });
});

describe("Codex's version", () => {
  it("reads it from `codex --version`", () => {
    expect(codexVersionIn("codex-cli 0.175.0\n")).toBe("0.175.0");
    expect(codexVersionIn("codex-cli\n")).toBeUndefined();
  });

  it("says which newer version a model needs", () => {
    const model = (needs: string | null) => ({ slug: "m", minimal_client_version: needs });
    expect(codexVersionNeeded(model("0.180.0"), "0.175.0")).toBe("0.180.0");
    expect(codexVersionNeeded(model("0.175.0"), "0.175.0")).toBeUndefined();
    expect(codexVersionNeeded(model("0.98.0"), "0.175.0")).toBeUndefined();
    expect(codexVersionNeeded(model("0.176.0-alpha.2"), "0.175.9")).toBe("0.176.0-alpha.2");
    expect(codexVersionNeeded(model(null), "0.1.0")).toBeUndefined();
    expect(codexVersionNeeded(model("0.180.0"), undefined)).toBeUndefined();
  });

  it("tells an error that asks for a newer Codex", () => {
    expect(saysCodexIsOutdated("This model requires a newer version of Codex.")).toBe(true);
    expect(saysCodexIsOutdated("Please upgrade Codex to use gpt-x.")).toBe(true);
    expect(saysCodexIsOutdated("Update to the latest version to keep going.")).toBe(true);
    expect(saysCodexIsOutdated("The model `x` does not exist.")).toBe(false);
  });

  it("says when the account offers a model the Codex installed is too old for", async () => {
    const account = JSON.stringify({
      models: [{ slug: "luna", minimal_client_version: "0.180.0" }],
    });
    expect(
      await checkCodexModel("luna", codex({ code: 0, stdout: account }), undefined, "0.175.0"),
    ).toEqual({ offered: true, needs: "0.180.0" });
  });
});

describe("refusedModelIn", () => {
  it("reads the model out of the service's refusals", () => {
    expect(
      refusedModelIn("The model `gpt-6-luna` does not exist or you do not have access to it."),
    ).toBe("gpt-6-luna");
    expect(
      refusedModelIn("The 'o9' model is not supported when using Codex with a ChatGPT account."),
    ).toBe("o9");
    expect(refusedModelIn("model_not_found")).toBeUndefined();
  });
});

describe("tryCodexTurn", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "varys-codex-turn-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const turn = (mode: string, model?: string) =>
    tryCodexTurn({
      cwd: root,
      command: process.execPath,
      commandArgs: [fakeCodex],
      env: { ...process.env, FAKE_MODE: mode, FAKE_RECORD: join(root, "call.json") },
      ...(model === undefined ? {} : { model }),
    });

  it("runs one read-only turn that asks nothing and isn't kept, on the model given", async () => {
    expect((await turn("reply", "sol")).error).toBeUndefined();
    const { args } = JSON.parse(await readFile(join(root, "call.json"), "utf8"));
    expect(args).toEqual(expect.arrayContaining(["--sandbox", "read-only", "--ephemeral"]));
    expect(args).toContain('approval_policy="never"');
    expect(args[args.indexOf("--model") + 1]).toBe("sol");
  });

  it("says when the account refuses the model", async () => {
    const reply = await turn("unknown-model");
    expect(reply.error).toBe("model");
    expect(refusedModelIn(reply.detail ?? "")).toBe("gpt-6-luna");
  });
});

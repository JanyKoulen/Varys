import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunCodex } from "../../src/agents/codex-models.js";
import { varysPaths } from "../../src/core/paths.js";
import type { AgentReply } from "../../src/core/providers.js";
import {
  type CodexTurn,
  codexTurnNews,
  codexTurnProblem,
  settleCodexModel,
} from "../../src/setup/codex-model.js";

const refusal = (model: string): AgentReply => ({
  ok: false,
  spoken: "",
  error: "model",
  detail: `codex exited with 1: The model \`${model}\` does not exist or you do not have access to it.`,
});
const answer: AgentReply = { ok: true, spoken: "ok" };

/** Codex's catalog for the account, and the one it ships with. */
const catalog = (
  ...models: {
    slug: string;
    priority?: number;
    visibility?: string;
    minimal_client_version?: string;
  }[]
) => JSON.stringify({ models: models.map((model) => ({ visibility: "list", ...model })) });
const shipped = catalog({ slug: "default-one", priority: 1 }, { slug: "other", priority: 2 });

describe("settleCodexModel", () => {
  let root: string;
  let tried: (string | undefined)[];
  const paths = () => varysPaths({ VARYS_HOME: join(root, "varys") });
  const config = async () => JSON.parse(await readFile(paths().config, "utf8"));

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "varys-codex-model-"));
    await mkdir(join(root, "varys"), { recursive: true });
    await writeFile(paths().config, JSON.stringify({ agent: { default: "codex" } }));
    tried = [];
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function settle(
    answers: (model: string | undefined) => AgentReply,
    /** Null when `codex debug models` fails. */
    account: string | null = catalog(
      { slug: "pro-only", priority: 0, visibility: "hide" },
      { slug: "default-one", priority: 1 },
      { slug: "plus-one", priority: 3 },
      { slug: "other", priority: 2 },
    ),
  ): Promise<CodexTurn> {
    const run: RunCodex = async (args) => {
      if (args[0] === "--version") return { code: 0, stdout: "codex-cli 0.175.0\n" };
      return args.includes("--bundled")
        ? { code: 0, stdout: shipped }
        : { code: account === null ? 1 : 0, stdout: account ?? "" };
    };
    return settleCodexModel({
      paths: paths(),
      env: { CODEX_HOME: join(root, "codex") },
      userHome: join(root, "user"),
      run,
      updateCommand: async () => "npm install -g @openai/codex@latest",
      tryTurn: async (model) => {
        tried.push(model);
        return answers(model);
      },
    });
  }

  it("leaves a model the account takes as it is", async () => {
    expect(await settle(() => answer)).toEqual({ kind: "answered" });
    expect(tried).toEqual([undefined]);
    expect((await config()).agent).toEqual({ default: "codex" });
  });

  it("picks the first model the account lists when it refuses Codex's default", async () => {
    const turn = await settle((model) => (model === undefined ? refusal("default-one") : answer));
    expect(turn).toEqual({ kind: "switched", from: "default-one", to: "other" });
    expect(tried).toEqual([undefined, "other"]);
    expect((await config()).agent).toEqual({ default: "codex", codex: { model: "other" } });
    expect(codexTurnNews(turn)).toBe(
      "Your Codex account refused the model default-one, so Varys now runs Codex on other, one it offers.",
    );
  });

  it("replaces a model config.json sets that the account refuses", async () => {
    await writeFile(
      paths().config,
      JSON.stringify({ agent: { default: "codex", codex: { model: "gone" } } }),
    );
    const turn = await settle((model) => (model === "gone" ? refusal("gone") : answer));
    expect(turn).toEqual({ kind: "switched", from: "gone", to: "default-one" });
    expect((await config()).agent.codex).toEqual({ model: "default-one" });
  });

  it("says plainly when no model the account takes can be found", async () => {
    // Codex can't say what the account offers (only the catalog it ships with), or the one
    // picked is refused too.
    for (const account of [null, shipped]) {
      tried = [];
      const turn = await settle(() => refusal("default-one"), account);
      expect(turn).toEqual({ kind: "refused", model: "default-one" });
      expect(tried).toEqual([undefined]);
    }
    tried = [];
    expect(await settle(() => refusal("x"))).toEqual({ kind: "refused", model: "x" });
    expect(tried).toEqual([undefined, "default-one"]);
    expect((await config()).agent).toEqual({ default: "codex" });
    expect(codexTurnProblem({ kind: "refused", model: "x" }, "/c.json")).toEqual({
      text: "Codex is signed in, but your account refused the model x, so Varys's Codex runs fail.",
      fix: "in Codex, type /model to see the models your account offers, and set one as agent.codex.model in /c.json.",
    });
  });

  it("changes nothing when the turn doesn't finish", async () => {
    const timedOut: AgentReply = { ok: false, spoken: "", error: "timeout" };
    expect(await settle(() => timedOut)).toEqual({ kind: "untested", why: "it took too long" });
    const offline: AgentReply = { ok: false, spoken: "", error: "offline" };
    expect(await settle(() => offline)).toEqual({ kind: "untested", why: "no connection" });
    expect((await config()).agent).toEqual({ default: "codex" });
    expect(codexTurnProblem({ kind: "untested", why: "no connection" }, "/c.json")).toBeUndefined();
  });

  it("says when the Codex installed is too old for the model", async () => {
    const account = catalog(
      { slug: "newest", priority: 1, minimal_client_version: "0.180.0" },
      { slug: "older", priority: 2, minimal_client_version: "0.150.0" },
    );
    const update = {
      version: "0.175.0",
      needs: "0.180.0",
      command: "npm install -g @openai/codex@latest",
    };
    const turn = await settle(
      (model) => (model === undefined ? refusal("newest") : answer),
      account,
    );
    expect(turn).toEqual({ kind: "switched", from: "newest", to: "older", update });
    expect(codexTurnNews(turn)).toBe(
      "Codex 0.175.0 is too old for the model newest, which needs 0.180.0 or later, so Varys now runs Codex on older. To use newest, update Codex with `npm install -g @openai/codex@latest`.",
    );

    // Every model the account offers needs a newer Codex.
    await writeFile(paths().config, JSON.stringify({ agent: { default: "codex" } }));
    const only = catalog({
      slug: "newest",
      priority: 1,
      minimal_client_version: "0.180.0",
    });
    const stuck = await settle(() => refusal("newest"), only);
    expect(stuck).toEqual({ kind: "refused", model: "newest", update });
    expect(codexTurnProblem(stuck, "/c.json")).toEqual({
      text: "Codex 0.175.0 is too old for the model newest, which needs 0.180.0 or later, so Varys's Codex runs fail.",
      fix: "update Codex with `npm install -g @openai/codex@latest`.",
    });
  });

  it("goes by an error that asks for a newer Codex, even without a refused model", async () => {
    const outdated: AgentReply = {
      ok: false,
      spoken: "",
      error: "crash",
      detail: "codex exited with 1: This model requires a newer version of Codex.",
    };
    const turn = await settle((model) => (model === undefined ? outdated : answer));
    expect(turn).toEqual({
      kind: "switched",
      to: "default-one",
      update: { version: "0.175.0", command: "npm install -g @openai/codex@latest" },
    });
    expect(codexTurnNews(turn)).toBe(
      "Codex 0.175.0 is too old for Codex's default model, so Varys now runs Codex on default-one. To use it, update Codex with `npm install -g @openai/codex@latest`.",
    );
  });

  it("says when Codex is signed out", async () => {
    const out: AgentReply = { ok: false, spoken: "", error: "auth" };
    expect(await settle(() => out)).toEqual({ kind: "signed out" });
  });
});

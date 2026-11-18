import { describe, expect, it } from "vitest";
import { checkOpenAIKey, checkServiceKey } from "../../src/setup/key-check.js";
import { elevenlabsKey } from "../../src/voice/text-to-speech/elevenlabs.js";

const respond = (status: number) => async () => new Response("{}", { status });

describe("checkOpenAIKey", () => {
  it("accepts a working key and sends it only in the header", async () => {
    let seen: RequestInit | undefined;
    let url = "";
    const result = await checkOpenAIKey("sk-test", {
      fetch: async (input, init) => {
        url = String(input);
        seen = init;
        return new Response("{}", { status: 200 });
      },
    });
    expect(result).toEqual({ ok: true });
    expect(url).toBe("https://api.openai.com/v1/models");
    expect(seen?.headers).toEqual({ Authorization: "Bearer sk-test" });
  });

  it("reports a rejected key", async () => {
    expect(await checkOpenAIKey("sk-bad", { fetch: respond(401) })).toEqual({
      ok: false,
      rejected: true,
      detail: "HTTP 401",
    });
  });

  it("keeps network trouble apart from a bad key", async () => {
    expect(await checkOpenAIKey("sk", { fetch: respond(503) })).toEqual({
      ok: false,
      rejected: false,
      detail: "HTTP 503",
      status: 503,
    });
    const offline = await checkOpenAIKey("sk", {
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });
    expect(offline).toEqual({ ok: false, rejected: false, detail: "fetch failed" });
  });
});

describe("checkServiceKey", () => {
  it("asks ElevenLabs with its own header", async () => {
    let seen: RequestInit | undefined;
    let url = "";
    const result = await checkServiceKey(elevenlabsKey, "el-test", {
      fetch: async (input, init) => {
        url = String(input);
        seen = init;
        return new Response("{}", { status: 200 });
      },
    });
    expect(result).toEqual({ ok: true });
    expect(url).toBe("https://api.elevenlabs.io/v1/user");
    expect(seen?.headers).toEqual({ "xi-api-key": "el-test" });
  });

  it("turns down only what the service turns down", async () => {
    expect(await checkServiceKey(elevenlabsKey, "bad", { fetch: respond(401) })).toMatchObject({
      rejected: true,
    });
    // A key allowed to speak but not to read the account still works.
    expect(await checkServiceKey(elevenlabsKey, "scoped", { fetch: respond(403) })).toMatchObject({
      rejected: false,
      status: 403,
    });
  });

  it("says how long it waited when the service doesn't answer", async () => {
    const timeout = new Error("The operation was aborted due to timeout");
    timeout.name = "TimeoutError";
    const result = await checkServiceKey(elevenlabsKey, "slow", {
      fetch: async () => {
        throw timeout;
      },
      timeoutMs: 3000,
    });
    expect(result).toEqual({ ok: false, rejected: false, detail: "no answer within 3 seconds" });
  });
});

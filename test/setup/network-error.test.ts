import { createServer } from "node:net";
import { describe, expect, it } from "vitest";
import { explainNetworkError } from "../../src/setup/network-error.js";

const failed = (code: string, message = code) =>
  new TypeError("fetch failed", { cause: Object.assign(new Error(message), { code }) });

describe("explaining a failed download", () => {
  it("names a network that inspects secure connections", () => {
    const text = explainNetworkError(
      failed("SELF_SIGNED_CERT_IN_CHAIN", "self-signed certificate in certificate chain"),
      "https://github.com/k2-fsa/sherpa-onnx/releases/download/x.tar.bz2",
    );
    expect(text).toContain("github.com");
    expect(text).toContain("NODE_EXTRA_CA_CERTS");
  });

  it("asks whether the computer is online when the name doesn't resolve", () => {
    expect(explainNetworkError(failed("ENOTFOUND"), "https://huggingface.co/a/b")).toBe(
      "couldn't find huggingface.co: is this computer online?",
    );
  });

  it("says the connection broke off, from a real refused connection", async () => {
    // A port that was just free: nothing listens there.
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    await new Promise((resolve) => server.close(resolve));
    const url = `http://127.0.0.1:${port}/`;
    const error = await fetch(url).catch((caught: unknown) => caught);
    expect(explainNetworkError(error, url)).toBe(
      `the connection to 127.0.0.1:${port} broke off (ECONNREFUSED); check the internet connection`,
    );
  });

  it("keeps any other message", () => {
    expect(explainNetworkError(new Error("The wake-word download failed its checksum"))).toBe(
      "The wake-word download failed its checksum",
    );
    expect(explainNetworkError(failed("SOMETHING_NEW", "odd"), "https://github.com/x")).toBe(
      "couldn't reach github.com (odd)",
    );
  });
});

import { describe, expect, it } from "vitest";
import {
  hiddenSecret,
  hideCopiedSecrets,
  hideSecrets,
  looksLikePassword,
  namesSecret,
} from "../../src/core/secrets.js";

/**
 * A made-up key body: letters of both cases and digits, the same every run. Keys are put
 * together here rather than written out, so the repository's own secret scan stays quiet.
 */
function randomish(length: number, seed = 7): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let state = seed;
  let out = "";
  for (let index = 0; index < length; index++) {
    state = (state * 1103515245 + 12345) % 2147483648;
    out += alphabet[(state >>> 16) % alphabet.length];
  }
  return out;
}

const join = (...parts: string[]) => parts.join("");
const hidden = hiddenSecret;

describe("hideSecrets", () => {
  it("hides keys and tokens by their prefix", () => {
    const keys = [
      join("sk-", "ant-", "api03-", randomish(40)),
      join("sk-", "proj-", randomish(48)),
      join("gh", "p_", randomish(36)),
      join("github", "_pat_", randomish(60)),
      join("glpat", "-", randomish(20)),
      join("xox", "b-", "1234-5678-", randomish(24)),
      join("AKIA", "ABCDEFGHIJKLMNOP"),
      join("AIza", randomish(35)),
      join("sk_", "live_", randomish(24)),
      join("npm", "_", randomish(36)),
      join("hf", "_", randomish(34)),
      join("eyJ", randomish(20), ".eyJ", randomish(30), ".", randomish(20)),
    ];
    for (const key of keys) {
      expect(hideSecrets(`use ${key} for it`)).toBe(`use ${hidden} for it`);
    }
  });

  it("hides a private key, also one cut short", () => {
    const begin = join("-----BEGIN ", "OPENSSH PRIVATE KEY-----");
    const end = join("-----END ", "OPENSSH PRIVATE KEY-----");
    const block = `${begin}\n${randomish(64)}\n${randomish(64)}\n${end}`;
    expect(hideSecrets(`key:\n${block}\ndone`)).toBe(`key:\n${hidden}\ndone`);
    expect(hideSecrets(`key:\n${begin}\n${randomish(64)}`)).toBe(`key:\n${hidden}`);
  });

  it("hides passwords in addresses, headers and commands", () => {
    expect(hideSecrets("postgres://admin:Pa55word@db.example.com/app")).toBe(
      `postgres://admin:${hidden}@db.example.com/app`,
    );
    expect(hideSecrets(`Authorization: Bearer ${randomish(30)}`)).toBe(
      `Authorization: Bearer ${hidden}`,
    );
    expect(hideSecrets(`curl -u user:${"s3cret"}Pass https://example.com`)).toBe(
      `curl -u user:${hidden} https://example.com`,
    );
    expect(hideSecrets("https://example.com/cb?access_token=abc123def456&page=2")).toBe(
      `https://example.com/cb?access_token=${hidden}&page=2`,
    );
    expect(hideSecrets("https://example.com/f?X-Amz-Signature=0a1b2c3d4e5f")).toBe(
      `https://example.com/f?X-Amz-Signature=${hidden}`,
    );
  });

  it("hides the values of settings named like a secret", () => {
    expect(hideSecrets("DB_PASSWORD=hunter22")).toBe(`DB_PASSWORD=${hidden}`);
    expect(hideSecrets(`export OPENAI_API_KEY="${randomish(40)}"`)).toBe(
      `export OPENAI_API_KEY="${hidden}"`,
    );
    expect(hideSecrets('{"clientSecret": "a8f-29x-Q1"}')).toBe(`{"clientSecret": "${hidden}"}`);
    expect(hideSecrets("password: CorrectHorseBatteryStaple")).toBe(`password: ${hidden}`);
  });

  it("leaves words, numbers, paths, links and code as they are", () => {
    const kept = [
      "Sales rose 4% this quarter, see https://example.com/report?page=2.",
      "password: forgotten",
      "token: string;",
      "apiKey: options.apiKey,",
      "const token = readToken(path);",
      "API_KEY=$API_KEY",
      "password: ********",
      "max_tokens=1500 token_count: 12345",
      "PWD=/Users/example/projects",
      "AUTH_URL=https://example.com/login",
      "keyboard: enter, sortKey: createdAt, primaryKey: id",
      `commit ${"0123456789abcdef".repeat(2)}0123456789 on main`,
      "session: 1b4e28ba-2fa1-11d2-883f-0016d3cca427",
      "The author: Example Writer. Basic authentication is off.",
      "class sk-button-primary-large-variant",
      "https://example.com/search?keyword=apple&author=someone",
      "https://docs.example.com/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit",
    ];
    for (const text of kept) expect(hideSecrets(text)).toBe(text);
  });

  it("reads a setting's name by its words", () => {
    expect(namesSecret("DB_PASSWORD")).toBe(true);
    expect(namesSecret("apiToken")).toBe(true);
    expect(namesSecret("client-secret")).toBe(true);
    expect(namesSecret("aws_secret_access_key")).toBe(true);
    expect(namesSecret("APIKey")).toBe(true);
    expect(namesSecret("keyboard")).toBe(false);
    expect(namesSecret("sortKey")).toBe(false);
    expect(namesSecret("author")).toBe(false);
    expect(namesSecret("max_tokens")).toBe(false);
  });
});

describe("hideCopiedSecrets", () => {
  it("hides a long random string standing on its own", () => {
    const key = randomish(40);
    expect(hideCopiedSecrets(key)).toBe(hidden);
    expect(hideCopiedSecrets(`the new key is ${key} for staging`)).toBe(
      `the new key is ${hidden} for staging`,
    );
  });

  it("keeps long names, hashes and ids, and keys inside links", () => {
    const kept = [
      "getUserProfileByIdAndOrganization2",
      "useEffectCleanupFunctionExamplesV2",
      "Hello_World_This_Is_A_Test_Name_123",
      "0123456789abcdef0123456789abcdef01234567",
      "1b4e28ba-2fa1-11d2-883f-0016d3cca427",
      `https://example.com/files/${randomish(40)}/view`,
      `/Users/example/${randomish(40)}`,
    ];
    for (const text of kept) expect(hideCopiedSecrets(text)).toBe(text);
  });

  it("hides most generated keys and passes most names", () => {
    let caught = 0;
    for (let seed = 1; seed <= 200; seed++) {
      if (hideCopiedSecrets(randomish(32, seed)) === hidden) caught++;
    }
    expect(caught).toBeGreaterThanOrEqual(190);
  });

  it("hides a password copied alone", () => {
    expect(hideCopiedSecrets("Tr0ub4dor&3")).toBe(hidden);
    expect(hideCopiedSecrets("  Summer2024!\n")).toBe(hidden);
  });

  it("keeps a word, a name, an address or a file copied alone", () => {
    for (const text of [
      "hello",
      "README.md",
      "Report-2024_Final.pdf",
      "user.one@example.com",
      "https://example.com/A1b-2",
      "/Users/example/Notes-2024!",
      "Café au lait, 2 for 5€!",
      "v1.2.3-Beta",
    ]) {
      expect(looksLikePassword(text)).toBe(false);
      expect(hideCopiedSecrets(text)).toBe(text);
    }
  });
});

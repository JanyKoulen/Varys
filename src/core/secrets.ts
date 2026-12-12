// Passwords, keys and tokens kept out of what Varys passes on: what the screen shows an agent's
// model, and the trace file. A secret is replaced by `hiddenSecret`, so the agent still knows
// something was there. The shapes are the ones secret scanners such as gitleaks and GitHub's
// secret scanning look for: a service's key prefix, a private key block, a password in an
// address, a value named like a password or key. Text the user selected or copied is also
// checked for a long random string on its own and for a password copied alone. Words, numbers,
// paths, links, hashes and ids stay as they are.

/** What a secret is replaced by. */
export const hiddenSecret = "[secret hidden]";

/** A private key's block, to its end or to the end of the text when it was cut. */
const privateKey =
  /-----BEGIN[A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END[A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g;

/** Keys and tokens whose own prefix says what they are, as the services document them. */
const prefixedToken = new RegExp(
  `(?<![A-Za-z0-9])(?:${[
    "sk-ant-[A-Za-z0-9_-]{20,}", // Anthropic
    // OpenAI's, which always have digits and capitals, unlike a name such as sk-button-large.
    "sk-(?:proj-|svcacct-|admin-)?(?=[\\w-]*\\d)(?=[\\w-]*[A-Z])[A-Za-z0-9_-]{20,}",
    "gh[pousr]_[A-Za-z0-9]{36,}", // GitHub
    "github_pat_[A-Za-z0-9_]{40,}",
    "glpat-[A-Za-z0-9_-]{20,}", // GitLab
    "xox[abeposr]-[A-Za-z0-9-]{10,}", // Slack
    "https://hooks\\.slack\\.com/(?:services|workflows|triggers)/[A-Za-z0-9+/_-]{20,}",
    "(?:AKIA|ASIA|ABIA|ACCA)[A-Z2-7]{16}", // AWS access key ids
    "AIza[A-Za-z0-9_-]{35}", // Google
    "(?:sk|rk)_(?:live|test|prod)_[A-Za-z0-9]{16,}", // Stripe
    "whsec_[A-Za-z0-9+/=]{24,}",
    "npm_[A-Za-z0-9]{36}", // npm
    "pypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{50,}", // PyPI
    "hf_[A-Za-z0-9]{34,}", // Hugging Face
    "AGE-SECRET-KEY-1[0-9A-Z]{58}", // age
    "do[opr]_v1_[a-f0-9]{64}", // DigitalOcean
    "lin_api_[A-Za-z0-9]{40}", // Linear
    "eyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}", // JSON web tokens
  ].join("|")})`,
  "g",
);

/** The password in an address: scheme://user:password@host. */
const addressPassword = /([a-z][a-z0-9+.-]*:\/\/[^\s:@/]*:)([^\s@/]+)@/gi;

/** `Authorization: Bearer …` and `Basic …`, and curl's `-u user:password`. */
const headerCredential = /\b(Bearer|Basic)(\s+)([A-Za-z0-9._~+/-]{12,}=*)/g;
const curlUser = /((?:^|\s)(?:-u|--user)\s+["']?[^\s:"']+:)([^\s"']+)/g;

/** `name=value` in an address's query or fragment. */
const queryValue = /([?&#;])([\w.%-]+)=([^&#\s"'<>]+)/g;

/** `name = value`, `name: value`, `"name": "value"`, as in settings, code and environments. */
const namedValue = /([A-Za-z_][\w.-]*)(["']?[ \t]*(?::|=|=>)[ \t]*["'`]?)([^\s"'`,;)}\]]+)/g;

/** Words that name a secret in a setting's name: `DB_PASSWORD`, `apiToken`, `client-secret`. */
const secretWords = new Set([
  "password",
  "passwd",
  "passphrase",
  "pass",
  "pwd",
  "secret",
  "token",
  "apikey",
  "credential",
  "credentials",
  "auth",
  "authorization",
  "privatekey",
  "otp",
]);

/** Words that make a `key` a secret one: `api_key`, `SECRET_KEY`, `privateKey`. */
const keyKinds = new Set([
  "api",
  "access",
  "secret",
  "private",
  "client",
  "auth",
  "encryption",
  "signing",
  "master",
  "license",
  "account",
  "service",
  "subscription",
]);

/** A name's words: `DB_PASSWORD` and `dbPassword` are both db and password. */
function nameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "");
}

/** Whether a setting or field of this name holds a secret. */
export function namesSecret(name: string): boolean {
  const words = nameWords(name);
  return words.some(
    (word, index) =>
      secretWords.has(word) || (word === "key" && keyKinds.has(words[index - 1] ?? "")),
  );
}

/** A query parameter that holds a secret: also a `key` or a signed link's `sig` or `Signature`. */
function queryNamesSecret(name: string): boolean {
  const last = nameWords(name).at(-1) ?? "";
  return ["key", "sig", "signature"].includes(last) || namesSecret(name);
}

/** Values that stand for a secret rather than being one. */
const placeholder =
  /^(?:[*•●·xX.]+|<[^>]*>|\$\{?[\w.:-]+\}?|%\w+%|\{\{.*\}\}|null|none|nil|true|false|undefined|required|optional|string|redacted|changeme|example|your[\w-]*|\[secret)$/i;

/** Whether the value of a secret-named setting is a secret: not a word, number, path or reference. */
function valueIsSecret(value: string): boolean {
  if (value.length < 6 || placeholder.test(value)) return false;
  // A number, a path, a link or an address.
  if (/^[\d.,:-]+$/.test(value) || /^(?:~|\.{0,2}\/|[A-Za-z]:\\)/.test(value)) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) || /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(value)) {
    return false;
  }
  // Code that names where the secret is: process.env.TOKEN, options.apiKey, readToken().
  if (value.includes("(") || /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(value)) return false;
  // A word or a name, unless it is long enough to be a passphrase.
  if (/^[A-Za-z_]+$/.test(value)) return value.length >= 16;
  return true;
}

/**
 * `text` with the secrets it surely holds hidden: keys and tokens by their prefix, private
 * keys, passwords in addresses and headers, and the values of settings named like a secret.
 */
export function hideSecrets(text: string): string {
  return text
    .replace(privateKey, hiddenSecret)
    .replace(prefixedToken, hiddenSecret)
    .replace(addressPassword, `$1${hiddenSecret}@`)
    .replace(headerCredential, (whole, kind: string, space: string, value: string) =>
      /\d/.test(value) && /[A-Za-z]/.test(value) ? `${kind}${space}${hiddenSecret}` : whole,
    )
    .replace(curlUser, `$1${hiddenSecret}`)
    .replace(queryValue, (whole, mark: string, name: string, value: string) =>
      queryNamesSecret(name) && value.length >= 6 && !placeholder.test(value)
        ? `${mark}${name}=${hiddenSecret}`
        : whole,
    )
    .replace(namedValue, (whole, name: string, between: string, value: string) =>
      namesSecret(name) && valueIsSecret(value) ? `${name}${between}${hiddenSecret}` : whole,
    );
}

/** Bits of surprise a character carries in `text`: random keys score high, words low. */
function entropy(text: string): number {
  const counts = new Map<string, number>();
  for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) {
    const share = count / text.length;
    bits -= share * Math.log2(share);
  }
  return bits;
}

/** Letters of both cases and digits: what a generated key has and a word or a hash doesn't. */
const mixed = (text: string) => /[a-z]/.test(text) && /[A-Z]/.test(text) && /\d/.test(text);

/** How much of `text` is words, `Like` or `this`: much of a name, little of a random key. */
function wordShare(text: string): number {
  let inWords = 0;
  for (const word of text.matchAll(/[A-Z]?[a-z]{4,}|[A-Z][a-z]{3}/g)) inWords += word[0].length;
  return inWords / text.length;
}

/**
 * Whether a long string is random enough to be a key: letters of both cases and digits, varied,
 * and mostly not words. Generated keys of 32 characters score about 4.5 bits a character and
 * have under half their length in words; names such as `getUserProfileByIdAndOrganization2`
 * are mostly words, and hashes have no capitals.
 */
function looksRandom(text: string): boolean {
  return mixed(text) && entropy(text) >= 4 && wordShare(text) < 0.5;
}

/**
 * A long string standing on its own, such as a key copied out of a settings page. One inside a
 * link or a path is part of an address, such as a document's id, and stays.
 */
const standalone = /(?<=^|[\s"'`=:,;(){}[\]<>])[A-Za-z0-9_+=-]{32,}(?=$|[\s"'`,;(){}[\]<>])/g;

/**
 * Whether `text` is, as a whole, a password copied alone: one word of 8 to 64 characters with
 * small and capital letters, digits and symbols, as password generators make them, that isn't
 * a link, an address, a path, a file name or a version.
 */
export function looksLikePassword(text: string): boolean {
  const word = text.trim();
  if (word.length < 8 || word.length > 64 || /\s/.test(word)) return false;
  // A symbol other than _, which names such as `Test_Name_2` have too.
  if (!mixed(word) || !/[^\w]/.test(word)) return false;
  // A link, an email address, a path, or a setting such as NAME=value, which is read by its name.
  if (/:\/\/|^[^@]+@[^@]+\.[a-z]{2,}$|^[~/]|\\|^[A-Za-z_][\w.-]*[:=]/i.test(word)) return false;
  // A file name or a version number.
  return !/^[\w.-]+\.[A-Za-z0-9]{1,5}$|^v?\d+(?:\.\d+)+/.test(word);
}

/**
 * Text the user selected or copied with its secrets hidden: those `hideSecrets` finds, a long
 * random string on its own, and the whole text when it is a password copied alone.
 */
export function hideCopiedSecrets(text: string): string {
  if (looksLikePassword(text)) return hiddenSecret;
  return hideSecrets(text).replace(standalone, (word) => (looksRandom(word) ? hiddenSecret : word));
}

import { X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { runCommand } from "../agents/process.js";
import { exists } from "../core/files.js";
import { errorCode } from "../core/unknown.js";

// Trusting Varys's own certificate authority on this computer, the way mkcert's `-install` and
// `caddy trust` do, so its pages open without a warning. Only in the user's own trust settings,
// never the whole system's, and only for websites: on a Mac the trust is limited to TLS.

export type TrustState = "trusted" | "not trusted" | "unknown";

/** Runs a program; resolves with its exit code, or null when it couldn't start. */
export type TrustExec = (command: string, args: string[]) => Promise<number | null>;

export interface TrustTools {
  platform?: NodeJS.Platform;
  userHome?: string;
  exec?: TrustExec;
}

/**
 * The user may have to answer the computer's own dialog (a password, Touch ID, Windows's
 * warning), so this waits longer than a command usually takes.
 */
function defaultTrustExec(command: string, args: string[]): Promise<number | null> {
  return runCommand(command, args, {
    cwd: homedir(),
    env: process.env,
    timeoutMs: 180_000,
  }).then((result) => (result.spawnError === undefined ? result.exitCode : null));
}

export interface VarysCertificates {
  /** The authority a device trusts once. */
  authority: string;
  /** The server certificate it signed, which says whether this computer trusts it. */
  server: string;
}

function certificatePaths(home: string): VarysCertificates {
  const certs = join(home, "certs");
  return { authority: join(certs, "authority.crt"), server: join(certs, "server.crt") };
}

/** Varys's authority, or undefined before Varys first started and made it. */
export async function readAuthority(home: string): Promise<X509Certificate | undefined> {
  try {
    return new X509Certificate(await readFile(certificatePaths(home).authority));
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

/** The authority's name, as the computer and phones list it, e.g. "Varys on Anns-Mac". */
function authorityLabel(authority: X509Certificate): string {
  return (
    authority.subject
      .split("\n")
      .find((line) => line.startsWith("CN="))
      ?.slice(3) ?? "Varys"
  );
}

function loginKeychain(userHome: string): string {
  return join(userHome, "Library", "Keychains", "login.keychain-db");
}

/** What trusting works with: the computer, how it runs tools, and Varys's certificates. */
async function trustParts(home: string, tools: TrustTools) {
  return {
    platform: tools.platform ?? process.platform,
    exec: tools.exec ?? defaultTrustExec,
    userHome: tools.userHome ?? homedir(),
    paths: certificatePaths(home),
    authority: await readAuthority(home),
  };
}

/** certutil's arguments for Chrome's certificate store on Linux, when there is one. */
async function chromeStore(
  platform: NodeJS.Platform,
  userHome: string,
): Promise<string[] | undefined> {
  const database = join(userHome, ".pki", "nssdb");
  return platform === "linux" && (await exists(database)) ? ["-d", `sql:${database}`] : undefined;
}

function stateOf(code: number | null): TrustState {
  return code === 0 ? "trusted" : code === null ? "unknown" : "not trusted";
}

/** Whether this computer trusts Varys's authority for websites. */
export async function trustState(home: string, tools: TrustTools = {}): Promise<TrustState> {
  const { platform, exec, userHome, paths, authority } = await trustParts(home, tools);
  if (authority === undefined) return "unknown";
  if (platform === "darwin") {
    // Asks macOS's own check, as Safari and Chrome do: the server certificate for localhost.
    const code = await exec("security", [
      "verify-cert",
      "-c",
      paths.server,
      "-p",
      "ssl",
      "-s",
      "localhost",
      "-L",
      "-q",
    ]);
    return stateOf(code);
  }
  if (platform === "win32") {
    const code = await exec("certutil", ["-user", "-verifystore", "Root", authority.serialNumber]);
    return stateOf(code);
  }
  const store = await chromeStore(platform, userHome);
  if (store === undefined) return "unknown";
  return stateOf(await exec("certutil", [...store, "-L", "-n", authorityLabel(authority)]));
}

/**
 * Whether the console's link can be HTTPS: the computer trusts Varys's certificate for every
 * browser on it. On a Mac and on Windows the trust is the system's, which browsers share; on
 * Linux it is only Chrome's store, and Firefox, the usual browser there, would warn about the
 * link, so the console stays on plain http://localhost, which every browser trusts.
 */
export async function consoleOverHttps(home: string, tools: TrustTools = {}): Promise<boolean> {
  const platform = tools.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "win32") return false;
  return (await trustState(home, tools)) === "trusted";
}

export interface TrustOutcome {
  ok: boolean;
  /** What happened, or what the user can do instead, in a sentence. */
  message: string;
}

/**
 * Has this computer trust Varys's authority for websites. On a Mac and on Windows the computer
 * asks the user first in a dialog of its own; on Linux it goes into the browsers' shared
 * certificate store (Chrome's), when there is one.
 */
export async function trustHere(home: string, tools: TrustTools = {}): Promise<TrustOutcome> {
  const { platform, exec, userHome, paths, authority } = await trustParts(home, tools);
  if (authority === undefined) {
    return { ok: false, message: "Varys makes its certificate when it first starts." };
  }
  if (platform === "darwin") {
    const code = await exec("security", [
      "add-trusted-cert",
      "-r",
      "trustRoot",
      "-p",
      "ssl",
      "-k",
      loginKeychain(userHome),
      paths.authority,
    ]);
    return code === 0
      ? { ok: true, message: "This Mac trusts Varys's certificate." }
      : { ok: false, message: "The Mac didn't trust it; nothing changed." };
  }
  if (platform === "win32") {
    const code = await exec("certutil", ["-user", "-addstore", "Root", paths.authority]);
    return code === 0
      ? { ok: true, message: "This computer trusts Varys's certificate." }
      : { ok: false, message: "Windows didn't trust it; nothing changed." };
  }
  const store = await chromeStore(platform, userHome);
  if (store !== undefined) {
    const code = await exec("certutil", [
      ...store,
      "-A",
      "-t",
      "C,,",
      "-n",
      authorityLabel(authority),
      "-i",
      paths.authority,
    ]);
    if (code === 0)
      return { ok: true, message: "Chrome on this computer trusts Varys's certificate." };
  }
  return {
    ok: false,
    message: `Add ${paths.authority} to your browser's certificate authorities to trust it.`,
  };
}

/** Takes Varys's authority out of this computer's trust again. */
export async function untrustHere(home: string, tools: TrustTools = {}): Promise<TrustOutcome> {
  const { platform, exec, userHome, paths, authority } = await trustParts(home, tools);
  if (authority === undefined) return { ok: true, message: "Varys has no certificate yet." };
  if (platform === "darwin") {
    const trust = await exec("security", ["remove-trusted-cert", paths.authority]);
    const sha1 = authority.fingerprint.replaceAll(":", "");
    await exec("security", ["delete-certificate", "-Z", sha1, loginKeychain(userHome)]);
    return trust === 0
      ? { ok: true, message: "This Mac no longer trusts Varys's certificate." }
      : { ok: false, message: "The Mac kept trusting it; nothing changed." };
  }
  if (platform === "win32") {
    const code = await exec("certutil", ["-user", "-delstore", "Root", authority.serialNumber]);
    return code === 0
      ? { ok: true, message: "This computer no longer trusts Varys's certificate." }
      : { ok: false, message: "Windows kept trusting it; nothing changed." };
  }
  const store = await chromeStore(platform, userHome);
  if (store !== undefined) {
    const code = await exec("certutil", [...store, "-D", "-n", authorityLabel(authority)]);
    if (code === 0) return { ok: true, message: "Chrome on this computer no longer trusts it." };
  }
  return { ok: false, message: "Remove it from your browser's certificate authorities." };
}

/**
 * How a phone trusts Varys's authority, from `url` (its /varys.crt): what iOS and Android ask
 * for, step by step. The fingerprint's start is what the phone shows under the certificate's
 * details, to check it is Varys's own.
 */
export function phoneSteps(url: string, authority: X509Certificate): string[] {
  const name = authorityLabel(authority);
  return [
    "iPhone or iPad:",
    `  1. Open ${url} in Safari, go past the warning this one time, and tap Allow, then Close.`,
    "  2. In Settings, tap Profile Downloaded near the top (or General > VPN & Device Management).",
    "  3. Tap Install, enter the passcode, tap Install twice more, then Done.",
    `  4. In Settings > General > About > Certificate Trust Settings, turn on "${name}".`,
    "Android:",
    `  1. Open ${url} in Chrome and go past the warning this one time; it saves Varys.crt.`,
    "  2. In Settings, search for CA certificate, tap Install anyway, and pick Varys.crt.",
    `Its SHA-256 fingerprint starts with ${authority.fingerprint256.slice(0, 23)}.`,
  ];
}

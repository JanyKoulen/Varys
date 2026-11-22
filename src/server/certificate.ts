import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
  X509Certificate,
} from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { isIPv4, isIPv6 } from "node:net";
import { join } from "node:path";
import { writePrivateFile } from "../core/files.js";
import { errorCode } from "../core/unknown.js";
import {
  bitString,
  boolean,
  contextTag,
  integer,
  objectIdentifier,
  octetString,
  sequence,
  set,
  smallInteger,
  time,
  utf8String,
} from "./der.js";

// iOS rejects user-trusted server certificates valid for more than 825 days; stay well below.
const VALIDITY_DAYS = 397;
const RENEW_BEFORE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const COMMON_NAME = "Varys local server";

const OID = {
  commonName: "2.5.4.3",
  ecPublicKey: "1.2.840.10045.2.1",
  ecdsaWithSha256: "1.2.840.10045.4.3.2",
  basicConstraints: "2.5.29.19",
  keyUsage: "2.5.29.15",
  extKeyUsage: "2.5.29.37",
  subjectAltName: "2.5.29.17",
  serverAuth: "1.3.6.1.5.5.7.3.1",
} as const;

export interface TlsCredentials {
  cert: string;
  key: string;
}

export interface CertificateOptions {
  hostnames: readonly string[];
  addresses: readonly string[];
  now?: Date;
}

function ipBytes(address: string): Buffer {
  if (isIPv4(address)) return Buffer.from(address.split(".").map(Number));
  if (!isIPv6(address) || address.includes(".")) {
    throw new Error(`unsupported IP address: ${address}`);
  }
  const [head = "", tail = ""] = address.split("::");
  const headGroups = head === "" ? [] : head.split(":");
  const tailGroups = tail === "" ? [] : tail.split(":");
  const missing = address.includes("::") ? 8 - headGroups.length - tailGroups.length : 0;
  const groups = [...headGroups, ...Array<string>(missing).fill("0"), ...tailGroups];
  const bytes = Buffer.alloc(16);
  for (const [index, group] of groups.entries()) {
    bytes.writeUInt16BE(Number.parseInt(group, 16), index * 2);
  }
  return bytes;
}

function extension(oid: string, value: Buffer, critical: boolean): Buffer {
  return sequence(objectIdentifier(oid), ...(critical ? [boolean(true)] : []), octetString(value));
}

function subjectAltName(hostnames: readonly string[], addresses: readonly string[]): Buffer {
  return sequence(
    ...hostnames.map((name) => contextTag(2, Buffer.from(name, "ascii"), false)),
    ...addresses.map((address) => contextTag(7, ipBytes(address), false)),
  );
}

/**
 * A certificate for Varys's names and addresses. With `privateKey`, the new certificate keeps
 * that key, so a device that trusts the key keeps trusting Varys.
 */
export function createSelfSignedCertificate(
  options: CertificateOptions,
  privateKey: KeyObject = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey,
): TlsCredentials {
  const now = options.now ?? new Date();
  const spki = createPublicKey(privateKey).export({ type: "spki", format: "der" });

  const serial = randomBytes(16);
  serial[0] = ((serial[0] ?? 0) & 0x7f) | 0x01;

  const name = sequence(set(sequence(objectIdentifier(OID.commonName), utf8String(COMMON_NAME))));
  const signatureAlgorithm = sequence(objectIdentifier(OID.ecdsaWithSha256));
  const notBefore = new Date(now.getTime() - DAY_MS);
  const notAfter = new Date(now.getTime() + VALIDITY_DAYS * DAY_MS);

  const extensions = sequence(
    extension(OID.basicConstraints, sequence(), true),
    extension(OID.keyUsage, bitString(Buffer.from([0x80]), 7), true),
    extension(OID.extKeyUsage, sequence(objectIdentifier(OID.serverAuth)), false),
    extension(OID.subjectAltName, subjectAltName(options.hostnames, options.addresses), false),
  );

  const tbsCertificate = sequence(
    contextTag(0, smallInteger(2), true),
    integer(serial),
    signatureAlgorithm,
    name,
    sequence(time(notBefore), time(notAfter)),
    name,
    spki,
    contextTag(3, extensions, true),
  );

  const signature = sign("sha256", tbsCertificate, privateKey);
  const certificate = sequence(tbsCertificate, signatureAlgorithm, bitString(signature));

  const base64 = certificate.toString("base64").replace(/.{1,64}/g, "$&\n");
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${base64}-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

/** True when the certificate is still valid for a while and covers every name we serve. */
export function certificateCovers(cert: string, options: CertificateOptions): boolean {
  const now = options.now ?? new Date();
  let parsed: X509Certificate;
  try {
    parsed = new X509Certificate(cert);
  } catch {
    return false;
  }
  if (new Date(parsed.validFrom).getTime() > now.getTime()) return false;
  if (new Date(parsed.validTo).getTime() < now.getTime() + RENEW_BEFORE_DAYS * DAY_MS) return false;
  return (
    options.hostnames.every((name) => parsed.checkHost(name) !== undefined) &&
    options.addresses.every((address) => parsed.checkIP(address) !== undefined)
  );
}

/**
 * The SHA-256 fingerprint of a certificate's key (its SubjectPublicKeyInfo), as AA:BB:…. It stays
 * the same when Varys renews its certificate for a new address, so devices pin this one.
 */
export function keyFingerprint(cert: string): string {
  const spki = new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" });
  return (createHash("sha256").update(spki).digest("hex").toUpperCase().match(/../g) ?? []).join(
    ":",
  );
}

/** The key Varys had, when it is one it can keep using. */
function usableKey(key: string | undefined): KeyObject | undefined {
  if (key === undefined) return undefined;
  try {
    const parsed = createPrivateKey(key);
    return parsed.asymmetricKeyType === "ec" &&
      parsed.asymmetricKeyDetails?.namedCurve === "prime256v1"
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

function keyMatches(cert: string, key: string): boolean {
  try {
    return new X509Certificate(cert).checkPrivateKey(createPrivateKey(key));
  } catch {
    return false;
  }
}

async function readIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

export interface LoadedCredentials extends TlsCredentials {
  generated: boolean;
}

/** Earlier addresses a new certificate keeps covering, besides the ones Varys has now. */
const keptAddresses = 8;

/**
 * The addresses a certificate covers, newest first as Varys writes them; none for one it can't
 * read. Node writes IPv6 in full, e.g. "0:0:0:0:0:0:0:1".
 */
function coveredAddresses(cert: string | undefined): string[] {
  if (cert === undefined) return [];
  try {
    const names = new X509Certificate(cert).subjectAltName ?? "";
    return names
      .split(", ")
      .filter((name) => name.startsWith("IP Address:"))
      .map((name) => name.slice("IP Address:".length))
      .filter((address) => isIPv4(address) || (isIPv6(address) && !address.includes(".")));
  } catch {
    return [];
  }
}

/**
 * Reuses the certificate in `certsDir` when it still fits, otherwise makes a new one with the
 * same key, so devices that pinned the key keep trusting Varys after its address changes. The
 * new one also covers the last few addresses the old one did: a laptop that goes back and forth
 * between home Wi-Fi and a phone's hotspot keeps one certificate, and a phone that accepted it
 * isn't asked again each time.
 */
export async function loadOrCreateCertificate(
  certsDir: string,
  options: CertificateOptions,
  /**
   * Addresses a new certificate covers too, but that don't need one, e.g. a VPN's beside the
   * Wi-Fi: phones there keep the certificate they accepted when only such an address is new.
   */
  alsoCover: readonly string[] = [],
): Promise<LoadedCredentials> {
  const certPath = join(certsDir, "server.crt");
  const keyPath = join(certsDir, "server.key");
  const [cert, key] = await Promise.all([readIfExists(certPath), readIfExists(keyPath)]);
  if (
    cert !== undefined &&
    key !== undefined &&
    certificateCovers(cert, options) &&
    keyMatches(cert, key)
  )
    return { cert, key, generated: false };
  await mkdir(certsDir, { recursive: true, mode: 0o700 });
  const wanted = [...new Set([...options.addresses, ...alsoCover])];
  const now = wanted.map((address) => ipBytes(address).toString("hex"));
  const earlier = coveredAddresses(cert)
    .filter((address) => !now.includes(ipBytes(address).toString("hex")))
    .slice(0, keptAddresses);
  const created = createSelfSignedCertificate(
    { ...options, addresses: [...wanted, ...earlier] },
    usableKey(key),
  );
  await writePrivateFile(keyPath, created.key);
  await writePrivateFile(certPath, created.cert);
  return { ...created, generated: true };
}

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
import { hostname } from "node:os";
import { join } from "node:path";
import { defined } from "../core/defined.js";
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

// The certificates that let phones reach Varys over HTTPS on the home network. Each installation
// makes its own certificate authority on first run, which the user trusts once on each phone
// (`varys trust`); it then signs server certificates for this computer's names and addresses and
// renews them before they run out. The authority may only vouch for local names and addresses, so
// trusting it can't be used against any other site.

// iOS rejects user-trusted server certificates valid for more than 825 days; stay well below.
const VALIDITY_DAYS = 397;
const RENEW_BEFORE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const COMMON_NAME = "Varys local server";
/** Like mkcert's, Varys's own authority lasts ten years; its server certificates far less. */
const AUTHORITY_VALIDITY_DAYS = 3650;
/** An authority this close to its end is replaced, with a new one to trust. */
const AUTHORITY_RENEW_BEFORE_DAYS = 90;

const OID = {
  commonName: "2.5.4.3",
  ecPublicKey: "1.2.840.10045.2.1",
  ecdsaWithSha256: "1.2.840.10045.4.3.2",
  basicConstraints: "2.5.29.19",
  keyUsage: "2.5.29.15",
  extKeyUsage: "2.5.29.37",
  subjectAltName: "2.5.29.17",
  nameConstraints: "2.5.29.30",
  subjectKeyIdentifier: "2.5.29.14",
  authorityKeyIdentifier: "2.5.29.35",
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
 * What Varys's own authority may vouch for: this computer and the local network, never a site
 * on the internet. Should its key ever leak, a phone that trusts it can't be fooled about any
 * other site. The ranges are the private, shared (CGNAT, Tailscale), loopback and link-local
 * ones; the names are localhost and Bonjour's .local.
 */
const PERMITTED_RANGES: ReadonlyArray<readonly [string, number]> = [
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
];
const PERMITTED_DOMAINS = ["localhost", "local"] as const;

function prefixMask(bits: number, length: number): Buffer {
  const mask = Buffer.alloc(length);
  for (let bit = 0; bit < bits; bit++) mask[bit >> 3] = (mask[bit >> 3] ?? 0) | (0x80 >> (bit & 7));
  return mask;
}

/** Whether Varys's authority may vouch for this address. */
export function isLocalAddress(address: string): boolean {
  let bytes: Buffer;
  try {
    bytes = ipBytes(address);
  } catch {
    return false;
  }
  return PERMITTED_RANGES.some(([base, bits]) => {
    const network = ipBytes(base);
    if (network.length !== bytes.length) return false;
    const mask = prefixMask(bits, network.length);
    return bytes.every((byte, index) => (byte & (mask[index] ?? 0)) === network[index]);
  });
}

/** Whether Varys's authority may vouch for this name: localhost, or one ending in .local. */
export function isLocalName(name: string): boolean {
  const lower = name.toLowerCase();
  return PERMITTED_DOMAINS.some((domain) => lower === domain || lower.endsWith(`.${domain}`));
}

function nameConstraints(): Buffer {
  const subtrees = [
    ...PERMITTED_DOMAINS.map((domain) => contextTag(2, Buffer.from(domain, "ascii"), false)),
    ...PERMITTED_RANGES.map(([base, bits]) => {
      const network = ipBytes(base);
      return contextTag(7, Buffer.concat([network, prefixMask(bits, network.length)]), false);
    }),
  ].map((name) => sequence(name));
  return sequence(contextTag(0, Buffer.concat(subtrees), true));
}

function keyIdentifier(key: KeyObject): Buffer {
  const spki = createPublicKey(key).export({ type: "spki", format: "der" });
  return createHash("sha256").update(spki).digest().subarray(0, 20);
}

function distinguishedName(commonName: string): Buffer {
  return sequence(set(sequence(objectIdentifier(OID.commonName), utf8String(commonName))));
}

function toPem(der: Buffer): string {
  const base64 = der.toString("base64").replace(/.{1,64}/g, "$&\n");
  return `-----BEGIN CERTIFICATE-----\n${base64}-----END CERTIFICATE-----\n`;
}

interface Signed {
  subject: string;
  subjectKey: KeyObject;
  issuer: string;
  issuerKey: KeyObject;
  notBefore: Date;
  notAfter: Date;
  extensions: Buffer[];
}

function signCertificate(parts: Signed): string {
  const serial = randomBytes(16);
  serial[0] = ((serial[0] ?? 0) & 0x7f) | 0x01;
  const signatureAlgorithm = sequence(objectIdentifier(OID.ecdsaWithSha256));
  const tbsCertificate = sequence(
    contextTag(0, smallInteger(2), true),
    integer(serial),
    signatureAlgorithm,
    distinguishedName(parts.issuer),
    sequence(time(parts.notBefore), time(parts.notAfter)),
    distinguishedName(parts.subject),
    createPublicKey(parts.subjectKey).export({ type: "spki", format: "der" }),
    contextTag(3, sequence(...parts.extensions), true),
  );
  const signature = sign("sha256", tbsCertificate, parts.issuerKey);
  return toPem(sequence(tbsCertificate, signatureAlgorithm, bitString(signature)));
}

function newKey(): KeyObject {
  return generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
}

function exportKey(key: KeyObject): string {
  return key.export({ type: "pkcs8", format: "pem" }).toString();
}

function serverExtensions(options: CertificateOptions): Buffer[] {
  return [
    extension(OID.basicConstraints, sequence(), true),
    extension(OID.keyUsage, bitString(Buffer.from([0x80]), 7), true),
    extension(OID.extKeyUsage, sequence(objectIdentifier(OID.serverAuth)), false),
    extension(OID.subjectAltName, subjectAltName(options.hostnames, options.addresses), false),
  ];
}

/**
 * A certificate for Varys's names and addresses that vouches for itself. With `privateKey`, the
 * new certificate keeps that key, so a device that trusts the key keeps trusting Varys.
 */
export function createSelfSignedCertificate(
  options: CertificateOptions,
  privateKey: KeyObject = newKey(),
): TlsCredentials {
  const now = options.now ?? new Date();
  const cert = signCertificate({
    subject: COMMON_NAME,
    subjectKey: privateKey,
    issuer: COMMON_NAME,
    issuerKey: privateKey,
    notBefore: new Date(now.getTime() - DAY_MS),
    notAfter: new Date(now.getTime() + VALIDITY_DAYS * DAY_MS),
    extensions: serverExtensions(options),
  });
  return { cert, key: exportKey(privateKey) };
}

/**
 * Varys's own certificate authority, as mkcert and Caddy make one: a device that trusts it once
 * trusts every certificate Varys makes later, for a new address too, with no warning. It may
 * vouch only for this computer and the local network (see {@link isLocalAddress}), and only for
 * servers, never for another authority.
 */
export function createAuthority(
  name: string,
  now: Date = new Date(),
  privateKey: KeyObject = newKey(),
): TlsCredentials {
  const cert = signCertificate({
    subject: name,
    subjectKey: privateKey,
    issuer: name,
    issuerKey: privateKey,
    notBefore: new Date(now.getTime() - DAY_MS),
    notAfter: new Date(now.getTime() + AUTHORITY_VALIDITY_DAYS * DAY_MS),
    extensions: [
      // A certificate authority that may sign server certificates but no other authority.
      extension(OID.basicConstraints, sequence(boolean(true), smallInteger(0)), true),
      // keyCertSign and cRLSign.
      extension(OID.keyUsage, bitString(Buffer.from([0x06]), 1), true),
      extension(OID.subjectKeyIdentifier, octetString(keyIdentifier(privateKey)), false),
      extension(OID.nameConstraints, nameConstraints(), true),
    ],
  });
  return { cert, key: exportKey(privateKey) };
}

/**
 * A server certificate for Varys's names and addresses, signed by its authority. Browsers refuse
 * one with a name or address the authority may not vouch for. With `privateKey`, the new
 * certificate keeps that key, so a device that pinned the key keeps trusting Varys.
 */
export function createServerCertificate(
  options: CertificateOptions,
  authority: TlsCredentials,
  privateKey: KeyObject = newKey(),
): TlsCredentials {
  const now = options.now ?? new Date();
  const issuer = new X509Certificate(authority.cert);
  const issuerKey = createPrivateKey(authority.key);
  const notAfter = Math.min(now.getTime() + VALIDITY_DAYS * DAY_MS, Date.parse(issuer.validTo));
  const cert = signCertificate({
    subject: COMMON_NAME,
    subjectKey: privateKey,
    issuer: commonNameOf(issuer),
    issuerKey,
    notBefore: new Date(now.getTime() - DAY_MS),
    notAfter: new Date(notAfter),
    extensions: [
      ...serverExtensions(options),
      extension(
        OID.authorityKeyIdentifier,
        sequence(contextTag(0, keyIdentifier(issuerKey), false)),
        false,
      ),
    ],
  });
  return { cert, key: exportKey(privateKey) };
}

/** The name a certificate goes by, e.g. "Varys on Anns-Mac"; undefined for one it can't read. */
export function authorityCommonName(cert: string): string | undefined {
  try {
    return commonNameOf(new X509Certificate(cert));
  } catch {
    return undefined;
  }
}

function commonNameOf(cert: X509Certificate): string {
  const line = cert.subject.split("\n").find((part) => part.startsWith("CN="));
  if (line === undefined) throw new Error("the authority has no name");
  return line.slice(3);
}

/** True when the certificate is valid for a while yet and covers every one of these names. */
function coversAll(
  cert: string,
  hostnames: readonly string[],
  addresses: readonly string[],
  now: Date,
): boolean {
  let parsed: X509Certificate;
  try {
    parsed = new X509Certificate(cert);
  } catch {
    return false;
  }
  if (new Date(parsed.validFrom).getTime() > now.getTime()) return false;
  if (new Date(parsed.validTo).getTime() < now.getTime() + RENEW_BEFORE_DAYS * DAY_MS) return false;
  return (
    hostnames.every((name) => parsed.checkHost(name) !== undefined) &&
    addresses.every((address) => parsed.checkIP(address) !== undefined)
  );
}

/**
 * True when the certificate is still valid for a while and covers every name we serve that
 * Varys's authority may vouch for. The others are never in it; asking for them again would only
 * make a new certificate each time.
 */
export function certificateCovers(cert: string, options: CertificateOptions): boolean {
  return coversAll(
    cert,
    options.hostnames.filter(isLocalName),
    options.addresses.filter(isLocalAddress),
    options.now ?? new Date(),
  );
}

/** True when the certificates cover every name and address we serve, outside ones too. */
export function credentialsCover(
  credentials: Pick<LoadedCredentials, "cert" | "outside">,
  options: CertificateOptions,
): boolean {
  const outside = options.addresses.filter((address) => !isLocalAddress(address));
  return (
    certificateCovers(credentials.cert, options) &&
    (outside.length === 0 ||
      (credentials.outside !== undefined &&
        coversAll(credentials.outside, [], outside, options.now ?? new Date())))
  );
}

/** Whether `authority` signed `cert`. */
export function issuedBy(cert: string, authority: string): boolean {
  try {
    const parsed = new X509Certificate(cert);
    const issuer = new X509Certificate(authority);
    return parsed.checkIssued(issuer) && parsed.verify(issuer.publicKey);
  } catch {
    return false;
  }
}

/** Whether `cert` is an authority Varys can keep signing with for a good while. */
function authorityUsable(cert: string, key: string, now: Date): boolean {
  try {
    const parsed = new X509Certificate(cert);
    return (
      parsed.ca &&
      usableKey(key) !== undefined &&
      parsed.checkPrivateKey(createPrivateKey(key)) &&
      Date.parse(parsed.validFrom) <= now.getTime() &&
      Date.parse(parsed.validTo) > now.getTime() + AUTHORITY_RENEW_BEFORE_DAYS * DAY_MS
    );
  } catch {
    return false;
  }
}

/** A certificate in DER, the form phones install. */
export function certificateDer(cert: string): Buffer {
  return new X509Certificate(cert).raw;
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
  /** Varys's own authority, which signed `cert`: the certificate a device trusts once. */
  authority: string;
  /**
   * For addresses the authority may not vouch for, such as a public one: a certificate Varys
   * signs itself, with the same key, as before it had an authority. Devices there accept it once.
   */
  outside?: string;
  generated: boolean;
}

/** The name devices list Varys's authority under, with the computer's, e.g. "Varys on Ann's Mac". */
export function authorityName(computer: string = hostname()): string {
  const plain = computer
    .replace(/\.local$/i, "")
    .replace(/[^A-Za-z0-9 ._-]/g, "")
    .trim()
    .slice(0, 40);
  return plain === "" ? "Varys local authority" : `Varys on ${plain}`;
}

/**
 * Varys's authority in `certsDir`, made the first time and again only when it nears its end
 * after ten years or its files are broken.
 */
export async function loadOrCreateAuthority(
  certsDir: string,
  now: Date = new Date(),
): Promise<TlsCredentials & { generated: boolean }> {
  const certPath = join(certsDir, "authority.crt");
  const keyPath = join(certsDir, "authority.key");
  const [cert, key] = await Promise.all([readIfExists(certPath), readIfExists(keyPath)]);
  if (cert !== undefined && key !== undefined && authorityUsable(cert, key, now))
    return { cert, key, generated: false };
  await mkdir(certsDir, { recursive: true, mode: 0o700 });
  const created = createAuthority(authorityName(), now);
  await writePrivateFile(keyPath, created.key);
  await writePrivateFile(certPath, created.cert);
  return { ...created, generated: true };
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
 * Reuses the certificate in `certsDir` when it still fits and Varys's authority signed it,
 * otherwise has the authority sign a new one with the same key, so devices that pinned the key
 * keep trusting Varys after its address changes. The new one also covers the last few addresses the old one did: a laptop that goes back and forth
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
  const authority = await loadOrCreateAuthority(certsDir, options.now);
  const [cert, key] = await Promise.all([readIfExists(certPath), readIfExists(keyPath)]);
  const wanted = [...new Set([...options.addresses, ...alsoCover])];
  const now = wanted.map((address) => ipBytes(address).toString("hex"));
  const earlier = (from: string | undefined, local: boolean) =>
    coveredAddresses(from)
      .filter(
        (address) =>
          isLocalAddress(address) === local && !now.includes(ipBytes(address).toString("hex")),
      )
      .slice(0, keptAddresses);

  let server: TlsCredentials & { generated: boolean };
  if (
    cert !== undefined &&
    key !== undefined &&
    certificateCovers(cert, options) &&
    keyMatches(cert, key) &&
    issuedBy(cert, authority.cert)
  ) {
    server = { cert, key, generated: false };
  } else {
    const created = createServerCertificate(
      {
        ...options,
        hostnames: options.hostnames.filter(isLocalName),
        addresses: [...wanted, ...earlier(cert, true)].filter(isLocalAddress),
      },
      authority,
      usableKey(key),
    );
    await writePrivateFile(keyPath, created.key);
    await writePrivateFile(certPath, created.cert);
    server = { ...created, generated: true };
  }

  const outsidePath = join(certsDir, "outside.crt");
  const needed = options.addresses.filter((address) => !isLocalAddress(address));
  const loaded = { cert: server.cert, key: server.key, authority: authority.cert };
  if (needed.length === 0) return { ...loaded, generated: server.generated };
  const outside = await readIfExists(outsidePath);
  if (
    outside !== undefined &&
    coversAll(outside, [], needed, options.now ?? new Date()) &&
    keyMatches(outside, server.key)
  ) {
    return { ...loaded, outside, generated: server.generated };
  }
  const created = createSelfSignedCertificate(
    {
      hostnames: [],
      addresses: [
        ...wanted.filter((address) => !isLocalAddress(address)),
        ...earlier(outside, false),
      ],
      ...defined({ now: options.now }),
    },
    createPrivateKey(server.key),
  );
  await writePrivateFile(outsidePath, created.cert);
  return { ...loaded, outside: created.cert, generated: true };
}

import { digestsEqual, hashToken, newToken } from "./tokens.js";

export const PAIRING_TTL_MS = 10 * 60 * 1000;
const MAX_ACTIVE = 5;

interface PairingCode {
  token: string;
  expiresAt: number;
}

/**
 * The link a phone opens to pair: the sensor page with the one-time token after `#pair=`. In the
 * fragment, the token never reaches the server's request line or a Referer header. It opens on
 * plain HTTP, where a phone that doesn't trust Varys's certificate yet sees how to trust it
 * instead of a warning; the page moves to HTTPS before it pairs.
 */
export function pairingLink(sensorUrl: string, token: string): string {
  return `${sensorUrl.replace(/^https:/, "http:")}#pair=${token}`;
}

export interface PairingTokens {
  create(): PairingCode;
  /** Returns true once for a valid, unexpired token; the token is spent either way. */
  consume(token: string): boolean;
}

/** One-time pairing tokens, kept in memory as hashes only. */
export function createPairingTokens(now: () => number = Date.now): PairingTokens {
  let active: Array<{ hash: string; expiresAt: number }> = [];

  const prune = () => {
    const time = now();
    active = active.filter((entry) => entry.expiresAt > time);
  };

  return {
    create() {
      prune();
      const token = newToken();
      const expiresAt = now() + PAIRING_TTL_MS;
      active.push({ hash: hashToken(token), expiresAt });
      // Opening the QR dialog repeatedly should not pile up live tokens.
      if (active.length > MAX_ACTIVE) active = active.slice(-MAX_ACTIVE);
      return { token, expiresAt };
    },
    consume(token) {
      const hash = hashToken(token);
      const index = active.findIndex((entry) => digestsEqual(entry.hash, hash));
      if (index === -1) return false;
      const [entry] = active.splice(index, 1);
      return entry !== undefined && entry.expiresAt > now();
    },
  };
}

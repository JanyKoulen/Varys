import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import * as z from "zod/mini";
import { writePrivateFile } from "../core/files.js";
import { errorCode } from "../core/unknown.js";
import { digestsEqual, hashToken, newToken } from "./tokens.js";

// The paired devices, in `~/.varys` and readable only by the user: each one's name and a hash of
// its token, never the token itself, with when and from where it was last seen.

const storedDevice = z.object({
  id: z.string().check(z.minLength(1)),
  name: z.string(),
  tokenHash: z.string().check(z.regex(/^[0-9a-f]{64}$/)),
  pairedAt: z.string(),
  lastSeenAt: z.optional(z.string()),
  /** The address it last reached Varys at, e.g. 192.168.1.20. */
  host: z.optional(z.string()),
});
type StoredDevice = z.infer<typeof storedDevice>;

const storeFile = z.object({ version: z.literal(1), devices: z.array(storedDevice) });

export interface DeviceInfo {
  id: string;
  name: string;
  pairedAt: string;
  lastSeenAt?: string;
  /** The address it last reached Varys at, e.g. 192.168.1.20. */
  host?: string;
}

export interface DeviceStore {
  list(): DeviceInfo[];
  get(id: string): DeviceInfo | undefined;
  /** Registers a device and returns its token; only the token's hash is stored. */
  add(name: string): Promise<{ device: DeviceInfo; token: string }>;
  /**
   * The device that is pairing again after this computer's address changed, if it is one: the
   * phone's browser kept its token for the old address and can't take it to the new one. It is
   * the one device of that name that is away and last reached Varys at another address, one
   * this computer no longer answers on (`stillHere`): a phone that can still reach its own
   * address kept its token, so one pairing elsewhere under its name is another phone.
   */
  returning(
    name: string,
    host: string | undefined,
    connected: (id: string) => boolean,
    stillHere?: (host: string) => boolean,
  ): DeviceInfo | undefined;
  /** A new token for a device pairing again at `host`; it keeps its id, name and place. */
  renew(id: string, host: string): Promise<{ device: DeviceInfo; token: string }>;
  authenticate(token: string): DeviceInfo | undefined;
  revoke(id: string): Promise<boolean>;
  /** It was seen now, at `host` when given. */
  touch(id: string, host?: string): Promise<void>;
  /** Resolves once every write started so far has finished. */
  flush(): Promise<void>;
}

function publicInfo({ tokenHash: _, ...info }: StoredDevice): DeviceInfo {
  return info;
}

/** Where a devices.json that can't be read is kept, beside it, e.g. devices.damaged.json. */
function damagedPath(path: string): string {
  return join(dirname(path), `${basename(path, ".json")}.damaged.json`);
}

/**
 * The paired devices kept in `path`. A file that can't be read, e.g. one cut short when the
 * computer lost power, is set aside rather than deleted, and Varys starts with none: phones
 * pair again, and nobody has to fix a file by hand.
 */
async function readStore(path: string, log: (line: string) => void): Promise<StoredDevice[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  }
  try {
    const parsed = storeFile.safeParse(JSON.parse(text));
    if (parsed.success) return parsed.data.devices;
  } catch {
    // Not JSON, e.g. empty or cut short: set aside like any other file that can't be read.
  }
  const aside = damagedPath(path);
  await rename(path, aside);
  log(
    `couldn't read the paired devices, so they are kept aside in ${aside}; pair phones again with p in the Varys view`,
  );
  return [];
}

/**
 * `name`, or "name 2", "name 3" and so on when a paired device has it: two family phones that
 * both kept "iPhone" can then be told apart, by the user and in what Varys says.
 */
function unusedName(name: string, taken: readonly string[]): string {
  const used = new Set(taken.map((each) => each.trim().toLowerCase()));
  if (!used.has(name.trim().toLowerCase())) return name;
  for (let count = 2; ; count++) {
    const next = `${name} ${count}`;
    if (!used.has(next.toLowerCase())) return next;
  }
}

/** "iPhone" for "iPhone 2": the name a device had before {@link unusedName} numbered it. */
function baseName(name: string): string {
  return name.trim().replace(/ \d+$/, "").toLowerCase();
}

/** Paired devices, persisted as JSON readable by the owner only. */
export async function openDeviceStore(
  path: string,
  options: { now?: () => Date; log?: (line: string) => void } = {},
): Promise<DeviceStore> {
  const now = options.now ?? (() => new Date());
  let devices = await readStore(path, options.log ?? (() => {}));
  let writing = Promise.resolve();

  const save = () => {
    const contents = `${JSON.stringify({ version: 1, devices }, null, 2)}\n`;
    const write = async () => {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writePrivateFile(path, contents);
    };
    // Writes run one after another; a failed write is reported to its caller only.
    writing = writing.then(write, write);
    return writing;
  };

  return {
    list: () => devices.map(publicInfo),
    get(id) {
      const device = devices.find((entry) => entry.id === id);
      return device === undefined ? undefined : publicInfo(device);
    },
    async add(name) {
      const token = newToken();
      const device: StoredDevice = {
        id: randomUUID(),
        name: unusedName(
          name,
          devices.map((entry) => entry.name),
        ),
        tokenHash: hashToken(token),
        pairedAt: now().toISOString(),
      };
      devices = [...devices, device];
      try {
        await save();
      } catch (error) {
        // The phone never gets its token, so the device could never connect.
        devices = devices.filter((entry) => entry.id !== device.id);
        throw error;
      }
      return { device: publicInfo(device), token };
    },
    returning(name, host, connected, stillHere = () => false) {
      if (host === undefined) return undefined;
      const away = devices.filter(
        (entry) =>
          baseName(entry.name) === baseName(name) &&
          !connected(entry.id) &&
          entry.host !== undefined &&
          entry.host !== host &&
          !stillHere(entry.host),
      );
      return away.length === 1 && away[0] !== undefined ? publicInfo(away[0]) : undefined;
    },
    async renew(id, host) {
      const device = devices.find((entry) => entry.id === id);
      if (device === undefined) throw new Error("that device was removed");
      const token = newToken();
      const renewed = { ...device, tokenHash: hashToken(token), host };
      const earlier = devices;
      devices = devices.map((entry) => (entry.id === id ? renewed : entry));
      try {
        await save();
      } catch (error) {
        devices = earlier;
        throw error;
      }
      return { device: publicInfo(renewed), token };
    },
    authenticate(token) {
      const hash = hashToken(token);
      // Check every entry so timing does not reveal which position matched.
      let match: StoredDevice | undefined;
      for (const device of devices) {
        if (digestsEqual(device.tokenHash, hash)) match = device;
      }
      return match === undefined ? undefined : publicInfo(match);
    },
    async revoke(id) {
      const remaining = devices.filter((device) => device.id !== id);
      if (remaining.length === devices.length) return false;
      devices = remaining;
      await save();
      return true;
    },
    // Each write's error already went to the caller that started it.
    flush: () =>
      writing.then(
        () => undefined,
        () => undefined,
      ),
    async touch(id, host) {
      const lastSeenAt = now().toISOString();
      devices = devices.map((device) =>
        device.id === id ? { ...device, lastSeenAt, host: host ?? device.host } : device,
      );
      await save();
    },
  };
}

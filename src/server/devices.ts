import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import * as z from "zod/mini";
import { writePrivateFile } from "../core/files.js";
import { errorCode } from "../core/unknown.js";
import { digestsEqual, hashToken, newToken } from "./tokens.js";

const storedDevice = z.object({
  id: z.string().check(z.minLength(1)),
  name: z.string(),
  tokenHash: z.string().check(z.regex(/^[0-9a-f]{64}$/)),
  pairedAt: z.string(),
  lastSeenAt: z.exactOptional(z.string()),
});
type StoredDevice = z.infer<typeof storedDevice>;

const storeFile = z.object({ version: z.literal(1), devices: z.array(storedDevice) });

export interface DeviceInfo {
  id: string;
  name: string;
  pairedAt: string;
  lastSeenAt?: string;
}

export interface DeviceStore {
  list(): DeviceInfo[];
  get(id: string): DeviceInfo | undefined;
  /** Registers a device and returns its token; only the token's hash is stored. */
  add(name: string): Promise<{ device: DeviceInfo; token: string }>;
  authenticate(token: string): DeviceInfo | undefined;
  revoke(id: string): Promise<boolean>;
  touch(id: string): Promise<void>;
  /** Resolves once every write started so far has finished. */
  flush(): Promise<void>;
}

function publicInfo({ tokenHash: _, ...info }: StoredDevice): DeviceInfo {
  return info;
}

async function readStore(path: string): Promise<StoredDevice[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${path} is not valid JSON. Delete it to forget all paired devices.`);
  }
  const parsed = storeFile.safeParse(json);
  if (!parsed.success) {
    throw new Error(`${path} has an unexpected format. Delete it to forget all paired devices.`);
  }
  return parsed.data.devices;
}

/**
 * `name`, or "name 2", "name 3" and so on when a paired device has it: two family phones that
 * both kept "iPhone" can then be told apart, by the user and in what Varys says.
 */
export function unusedName(name: string, taken: readonly string[]): string {
  const used = new Set(taken.map((each) => each.trim().toLowerCase()));
  if (!used.has(name.trim().toLowerCase())) return name;
  for (let count = 2; ; count++) {
    const next = `${name} ${count}`;
    if (!used.has(next.toLowerCase())) return next;
  }
}

/** Paired devices, persisted as JSON readable by the owner only. */
export async function openDeviceStore(
  path: string,
  now: () => Date = () => new Date(),
): Promise<DeviceStore> {
  let devices = await readStore(path);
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
    async touch(id) {
      const lastSeenAt = now().toISOString();
      devices = devices.map((device) => (device.id === id ? { ...device, lastSeenAt } : device));
      await save();
    },
  };
}

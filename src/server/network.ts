import { execFile } from "node:child_process";
import { isIPv4, isIPv6 } from "node:net";
import { hostname, type NetworkInterfaceInfo, networkInterfaces } from "node:os";

type Interfaces = NodeJS.Dict<NetworkInterfaceInfo[]>;

/**
 * Networks the computer makes for itself rather than joins: Docker and VM bridges, Hyper-V's
 * switches (WSL), VPN tunnels. A phone on the Wi-Fi can't reach Varys on these.
 */
const VIRTUAL_INTERFACE =
  /^(docker|br-|veth|virbr|lxcbr|lxdbr|podman|cni|vmnet|vboxnet|vethernet|virtualbox|vmware|bridge|utun|tun|tap|wg|tailscale|zt|zerotier|nordlynx)/i;

function isVirtualInterface(name: string): boolean {
  return VIRTUAL_INTERFACE.test(name);
}

/**
 * Non-internal IPv4 addresses a phone on the same network can reach. Those on real networks
 * (Wi-Fi, Ethernet) come first, as the first one is where phones are sent; then private ones.
 * Virtual ones are kept last, for a computer that has only a VPN.
 */
export function lanAddresses(interfaces: Interfaces = networkInterfaces()): string[] {
  return lanNetwork(interfaces).addresses;
}

/**
 * The computer's LAN addresses, as `lanAddresses` lists them, and the ones its certificate must
 * cover: those on real networks, or all of them on a computer that has only virtual ones. A
 * Docker or VPN network that comes up beside the Wi-Fi then doesn't replace the certificate
 * phones on the Wi-Fi already accepted.
 */
export function lanNetwork(interfaces: Interfaces = networkInterfaces()): {
  addresses: string[];
  certified: string[];
} {
  const virtual = new Map<string, boolean>();
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal && !entry.address.startsWith("169.254.")) {
        // An address on a real network counts as real, wherever else it shows up.
        virtual.set(
          entry.address,
          (virtual.get(entry.address) ?? true) && isVirtualInterface(name),
        );
      }
    }
  }
  const addresses = [...virtual.keys()].sort(
    (left, right) =>
      Number(virtual.get(left)) - Number(virtual.get(right)) || comparePrivateFirst(left, right),
  );
  const real = addresses.filter((address) => !virtual.get(address));
  return { addresses, certified: real.length > 0 ? real : addresses };
}

function isPrivateIPv4(address: string): boolean {
  const [a, b] = address.split(".").map(Number);
  return (
    a === 10 || (a === 172 && b !== undefined && b >= 16 && b <= 31) || (a === 192 && b === 168)
  );
}

function comparePrivateFirst(left: string, right: string): number {
  return Number(isPrivateIPv4(right)) - Number(isPrivateIPv4(left));
}

/** An IPv4 address as it is, also when a dual-stack socket gives it as `::ffff:192.168.1.20`. */
export function unmappedAddress(address: string): string {
  return address.toLowerCase().startsWith("::ffff:") && isIPv4(address.slice(7))
    ? address.slice(7)
    : address;
}

export function isLoopbackAddress(address: string | undefined): boolean {
  if (address === undefined) return false;
  const unmapped = unmappedAddress(address);
  if (isIPv4(unmapped)) return unmapped.startsWith("127.");
  if (isIPv6(unmapped)) return unmapped === "::1";
  return false;
}

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function macLocalHostName(): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile("scutil", ["--get", "LocalHostName"], { timeout: 2_000 }, (error, stdout) =>
      resolve(error === null ? stdout.trim() : undefined),
    );
  });
}

/**
 * This computer's name on the local network, the one Bonjour (mDNS) answers for, e.g.
 * "anns-macbook.local": on a Mac the one in Sharing settings, elsewhere the host name. Unlike an
 * address it stays the same on every network. Undefined when the name can't be one.
 */
export async function localName(
  platform: NodeJS.Platform = process.platform,
  host: string = hostname(),
  macName: () => Promise<string | undefined> = macLocalHostName,
): Promise<string | undefined> {
  const name = ((platform === "darwin" ? await macName() : undefined) ?? host.split(".")[0] ?? "")
    .trim()
    .toLowerCase();
  return DNS_LABEL.test(name) ? `${name}.local` : undefined;
}

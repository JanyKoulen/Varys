import { mkdtemp, rm } from "node:fs/promises";
import type { NetworkInterfaceInfo } from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:tls";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type RunningServer, startServer } from "../../src/server/start.js";
import { messageQueue, ofType, openSocket } from "./helpers.js";

// The computer's network, as the test sets it.
const network = vi.hoisted(() => ({ interfaces: {} as NodeJS.Dict<NetworkInterfaceInfo[]> }));
vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  networkInterfaces: () => network.interfaces,
}));

function wifi(address: string): NodeJS.Dict<NetworkInterfaceInfo[]> {
  return {
    wlan0: [
      {
        address,
        netmask: "255.255.255.0",
        family: "IPv4",
        mac: "00:00:00:00:00:00",
        internal: false,
        cidr: `${address}/24`,
      },
    ],
  };
}

/** Whether the certificate the server hands a new connection now covers `address`. */
function servedCertificateCovers(port: number, address: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port, rejectUnauthorized: false }, () => {
      const covers = socket.getPeerX509Certificate()?.checkIP(address) !== undefined;
      socket.destroy();
      resolve(covers);
    });
    socket.once("error", reject);
  });
}

describe("the computer's network changes while Varys runs", () => {
  let home: string;
  let server: RunningServer | undefined;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "varys-home-"));
  });
  afterEach(async () => {
    await server?.close();
    await rm(home, { recursive: true, force: true });
  });

  it("pairs phones on the address the computer has now, with a certificate that covers it", async () => {
    // Varys started before Wi-Fi was up.
    network.interfaces = {};
    server = await startServer({
      home,
      pagesDir: join(home, "pages"),
      port: 0,
      host: "127.0.0.1",
      log: () => {},
      findSpeakers: false,
      addressCheckMs: 10,
    });
    const { port } = server;
    expect(server.pairingLinks().links).toEqual([]);

    network.interfaces = wifi("192.168.1.20");
    await vi.waitFor(async () => {
      expect(server?.pairingLinks().links).toEqual([
        expect.stringMatching(`^https://192.168.1.20:${port}/sensor/#pair=`),
      ]);
      expect(await servedCertificateCovers(port, "192.168.1.20")).toBe(true);
    });

    // The laptop moves to another network.
    network.interfaces = wifi("10.0.0.7");
    await vi.waitFor(async () => {
      expect(server?.pairingLinks().links).toEqual([
        expect.stringMatching(`^https://10.0.0.7:${port}/sensor/#pair=`),
      ]);
      expect(await servedCertificateCovers(port, "10.0.0.7")).toBe(true);
    });
  });

  it("tells an open console the address phones connect to now", async () => {
    network.interfaces = wifi("192.168.1.20");
    server = await startServer({
      home,
      pagesDir: join(home, "pages"),
      port: 0,
      host: "127.0.0.1",
      log: () => {},
      findSpeakers: false,
      addressCheckMs: 10,
    });
    const { port } = server;
    const console = await openSocket(`wss://localhost:${port}/ws/console`, {
      origin: `https://localhost:${port}`,
    });
    const messages = messageQueue(console);
    const first = await messages.next<{ sensorUrls: string[] }>(ofType("status"));
    expect(first.sensorUrls).toEqual([`https://192.168.1.20:${port}/sensor/`]);

    // The laptop moves to another network while the console is open.
    network.interfaces = wifi("10.0.0.7");
    const next = await messages.next<{ sensorUrls: string[] }>(ofType("status"));
    expect(next.sensorUrls).toEqual([`https://10.0.0.7:${port}/sensor/`]);
    console.close();
    await vi.waitFor(async () =>
      expect(await servedCertificateCovers(port, "10.0.0.7")).toBe(true),
    );
  });
});

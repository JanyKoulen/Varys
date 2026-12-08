import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  descriptionAt,
  parseDescription,
  readDescription,
  ssdpSearch,
} from "../../src/sensors/dlna-discovery.js";

/** A renderer's description, as a TV gives it. */
function description({
  name = "Living room 55&quot; screen",
  category = "<df:X_deviceCategory>Display.TV.LCD Multimedia.DMR</df:X_deviceCategory>",
  model = "Example TV 55",
  control = "/upnp/control/AVTransport1",
} = {}) {
  return `<?xml version="1.0"?>
<root xmlns="urn:schemas-upnp-org:device-1-0" xmlns:df="http://schemas.microsoft.com/windows/2008/09/devicefoundation">
  <device>
    <deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType>
    ${category}
    <friendlyName>${name}</friendlyName>
    <manufacturer>Example Electronics</manufacturer>
    <modelName>${model}</modelName>
    <UDN>uuid:00000000-0000-4000-8000-000000000001</UDN>
    <serviceList>
      <service>
        <serviceType>urn:schemas-upnp-org:service:RenderingControl:1</serviceType>
        <controlURL>/upnp/control/RenderingControl1</controlURL>
      </service>
      <service>
        <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>
        <controlURL>${control}</controlURL>
      </service>
    </serviceList>
  </device>
</root>`;
}

const at = "http://192.168.1.22:9197/dmr";

describe("DLNA discovery", () => {
  it("searches for media renderers", () => {
    const search = ssdpSearch().toString();
    expect(search).toMatch(/^M-SEARCH \* HTTP\/1\.1\r\n/);
    expect(search).toContain("ST: urn:schemas-upnp-org:device:MediaRenderer:1");
  });

  it("takes a description address only on the device's own address", () => {
    const answer = (location: string) =>
      Buffer.from(`HTTP/1.1 200 OK\r\nLOCATION: ${location}\r\nST: x\r\n\r\n`);
    expect(descriptionAt(answer(at), "192.168.1.22")).toBe(at);
    expect(descriptionAt(answer("http://10.0.0.9/evil"), "192.168.1.22")).toBeUndefined();
    expect(descriptionAt(answer("file:///etc/passwd"), "192.168.1.22")).toBeUndefined();
    expect(descriptionAt(Buffer.from("garbage"), "192.168.1.22")).toBeUndefined();
  });

  it("reads a renderer's id, name, what it is and where it takes play requests", () => {
    expect(parseDescription(description(), at)).toEqual({
      id: "00000000000040008000000000000001",
      name: 'Living room 55" screen',
      model: "TV",
      address: "192.168.1.22",
      control: "http://192.168.1.22:9197/upnp/control/AVTransport1",
    });
    expect(
      parseDescription(description({ name: "Living room", category: "", model: "Sonos One" }), at),
    ).toMatchObject({ name: "Living room", model: "Sonos One" });
  });

  it("leaves out a renderer that sends play requests elsewhere, or can't take them", () => {
    expect(
      parseDescription(description({ control: "http://10.0.0.9/upnp/control" }), at),
    ).toBeUndefined();
    expect(parseDescription(description().replace("AVTransport:1", "Other:1"), at)).toBeUndefined();
    expect(parseDescription("<root/>", at)).toBeUndefined();
  });
});

describe("reading a renderer's description", () => {
  let server: Server | undefined;
  afterEach(() => {
    server?.closeAllConnections();
    server?.close();
  });

  /** A device on this computer that answers each path as `routes` says. */
  async function device(routes: Record<string, (response: ServerResponse) => void>) {
    server = createServer((request, response) => routes[request.url ?? ""]?.(response));
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it("reads one from the device that answered", async () => {
    const base = await device({ "/dmr": (response) => response.end(description()) });
    expect(await readDescription(`${base}/dmr`)).toMatchObject({ name: 'Living room 55" screen' });
  });

  it("gives up on one that keeps coming without a length", async () => {
    const endless = 32_000_000;
    let sent = 0;
    const base = await device({
      "/dmr": (response) => {
        // Chunked, so no length says how much is coming.
        const more = () => {
          while (sent < endless) {
            sent += 64 * 1024;
            if (!response.write("x".repeat(64 * 1024))) {
              response.once("drain", more);
              return;
            }
          }
          response.end();
        };
        more();
      },
    });
    expect(await readDescription(`${base}/dmr`)).toBeUndefined();
    expect(sent).toBeLessThan(endless);
  });

  it("doesn't follow a redirect elsewhere", async () => {
    let followed = false;
    const base = await device({
      "/dmr": (response) => response.writeHead(302, { location: "/elsewhere" }).end(),
      "/elsewhere": (response) => {
        followed = true;
        response.end(description());
      },
    });
    expect(await readDescription(`${base}/dmr`)).toBeUndefined();
    expect(followed).toBe(false);
  });
});

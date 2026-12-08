import { describe, expect, it } from "vitest";
import { onvifProbe, parseOnvifAnswer } from "../../src/sensors/onvif-discovery.js";

/** A camera's answer, as Reolink and Hikvision cameras send it. */
function answer(scopes: string, xaddrs = "http://192.168.1.40:8000/onvif/device_service"): Buffer {
  return Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>
<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://www.w3.org/2003/05/soap-envelope" xmlns:wsa="http://schemas.xmlsoap.org/ws/2004/08/addressing" xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery">
<SOAP-ENV:Body><d:ProbeMatches><d:ProbeMatch>
<wsa:EndpointReference><wsa:Address>urn:uuid:00000000-0000-4000-8000-000000000002</wsa:Address></wsa:EndpointReference>
<d:Types>dn:NetworkVideoTransmitter tds:Device</d:Types>
<d:Scopes>onvif://www.onvif.org/type/video_encoder ${scopes}</d:Scopes>
<d:XAddrs>${xaddrs}</d:XAddrs>
<d:MetadataVersion>1</d:MetadataVersion>
</d:ProbeMatch></d:ProbeMatches></SOAP-ENV:Body></SOAP-ENV:Envelope>`);
}

describe("ONVIF discovery", () => {
  it("asks for devices that send video", () => {
    const probe = onvifProbe("1234").toString();
    expect(probe).toContain("NetworkVideoTransmitter");
    expect(probe).toContain("uuid:1234");
  });

  it("reads a camera's id, name, model and address from its answer", () => {
    expect(
      parseOnvifAnswer(
        answer("onvif://www.onvif.org/name/Front%20door onvif://www.onvif.org/hardware/E1_Pro"),
      ),
    ).toEqual([
      {
        id: "00000000000040008000000000000002",
        name: "Front door",
        model: "E1 Pro",
        address: "192.168.1.40",
        service: "http://192.168.1.40:8000/onvif/device_service",
      },
    ]);
  });

  it("names a camera by its model when it gives no name, and takes its IPv4 address", () => {
    const [camera] = parseOnvifAnswer(
      answer(
        "onvif://www.onvif.org/hardware/DS-2CD2043G2",
        "http://[fe80::1]/onvif/device_service http://192.168.1.41/onvif/device_service",
      ),
    );
    expect(camera).toMatchObject({ name: "DS-2CD2043G2", address: "192.168.1.41" });
    expect(parseOnvifAnswer(answer(""))[0]?.name).toBe("Camera");
  });

  it("keeps where an answer came from, and takes the address it came from when it lists two", () => {
    const xaddrs = "http://10.0.0.8/onvif/device_service http://192.168.1.41/onvif/device_service";
    expect(parseOnvifAnswer(answer("", xaddrs), "192.168.1.41")[0]).toMatchObject({
      address: "192.168.1.41",
      from: "192.168.1.41",
    });
    expect(parseOnvifAnswer(answer("", xaddrs), "192.168.1.66")[0]).toMatchObject({
      address: "10.0.0.8",
      from: "192.168.1.66",
    });
  });

  it("cleans what a device on the network says about itself", () => {
    const [camera] = parseOnvifAnswer(answer("onvif://www.onvif.org/name/Gar%1Bage%07"));
    expect(camera?.name).toBe("Garage");
  });

  it("finds nothing in an answer it can't read", () => {
    expect(parseOnvifAnswer(Buffer.from("not xml"))).toEqual([]);
    expect(parseOnvifAnswer(answer("", "ftp://192.168.1.40/"))).toEqual([]);
    expect(parseOnvifAnswer(Buffer.alloc(70_000, 32))).toEqual([]);
  });
});

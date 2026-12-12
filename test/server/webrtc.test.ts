import { afterEach, describe, expect, it } from "vitest";
import { MediaStreamTrack, RTCPeerConnection, useOPUS } from "werift";
import { createWebRtcCalls } from "../../src/server/webrtc.js";

describe("WebRTC calls", () => {
  const opened: { close(): unknown }[] = [];
  afterEach(async () => {
    await Promise.all(opened.splice(0).map((each) => each.close()));
  });

  /** An offer as a phone's browser makes one; lite, so the test asks no STUN server either. */
  async function browserOffer(): Promise<string> {
    const caller = new RTCPeerConnection({ codecs: { audio: [useOPUS()] }, iceLite: true });
    opened.push(caller);
    caller.addTransceiver(new MediaStreamTrack({ kind: "audio" }), { direction: "sendrecv" });
    await caller.setLocalDescription(await caller.createOffer());
    return caller.localDescription?.sdp ?? "";
  }

  it("answers with its own addresses only, asking no STUN server for a public one", async () => {
    const { sdp, peer } = await createWebRtcCalls().answer(await browserOffer());
    opened.push(peer);
    expect(sdp).toContain("a=ice-lite");
    expect(sdp).toMatch(/typ host/);
    expect(sdp).not.toMatch(/typ srflx/);
  });
});

import dns from "node:dns";
import { syncBuiltinESMExports } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MediaStreamTrack, RTCPeerConnection, useOPUS } from "werift";
import { createWebRtcCalls } from "../../src/server/webrtc.js";

describe("WebRTC calls", () => {
  const opened: { close(): unknown }[] = [];
  afterEach(async () => {
    await Promise.all(opened.splice(0).map((each) => each.close()));
  });

  /** An offer as a phone's browser makes one, full ICE but with no STUN server to ask. */
  async function browserOffer(): Promise<string> {
    const caller = new RTCPeerConnection({
      codecs: { audio: [useOPUS()] },
      iceServers: [],
      iceUseDefaultStunServer: false,
    });
    opened.push(caller);
    caller.addTransceiver(new MediaStreamTrack({ kind: "audio" }), { direction: "sendrecv" });
    await caller.setLocalDescription(await caller.createOffer());
    if (caller.iceGatheringState !== "complete") {
      await caller.iceGatheringStateChange.watch((state) => state === "complete");
    }
    return caller.localDescription?.sdp ?? "";
  }

  it("answers with its own addresses only, asking no STUN server for a public one", async () => {
    const { sdp, peer } = await createWebRtcCalls().answer(await browserOffer());
    opened.push(peer);
    expect(sdp).toContain("a=ice-lite");
    expect(sdp).toMatch(/typ host/);
    expect(sdp).not.toMatch(/typ srflx/);
  });

  it("looks up no STUN server by name, not even werift's built-in one", async () => {
    const lookup = vi.spyOn(dns.promises, "lookup");
    // werift imports node:dns/promises as a module, which sees the spy only once synced.
    syncBuiltinESMExports();
    try {
      const { peer } = await createWebRtcCalls().answer(await browserOffer());
      opened.push(peer);
      expect(lookup).not.toHaveBeenCalled();
    } finally {
      lookup.mockRestore();
      syncBuiltinESMExports();
    }
  });
});

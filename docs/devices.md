# How a device talks to Varys

Anything that can open a secure WebSocket can be Varys's microphone, camera or speaker: a phone's browser (the console's QR code does this for you), a Raspberry Pi with a USB speakerphone, a small board with a microphone, or a bridge for a camera. This page is the whole protocol. [examples/plain-device.py](examples/plain-device.py) is a working microphone and speaker for a Linux board in about a hundred lines.

## 1. Get a pairing code

Run `varys pair` on the computer that runs Varys:

```
Pairing code, for one device within 10 minutes:
  q3Xk…
  A phone opens: https://192.168.1.50:8443/sensor/#pair=q3Xk…
  A device connects to: wss://192.168.1.50:8443/ws/sensor
  Its certificate's SHA-256 fingerprint: 4F:A2:…
```

A code works once, for one device, for ten minutes.

## 2. Connect

Open a WebSocket to `wss://<Varys computer>:8443/ws/sensor` (8443 unless Varys was started with `--port`).

- **Certificate.** Varys makes its own certificate for its computer; no certificate authority vouches for it. Check its SHA-256 fingerprint against the one `varys pair` printed (or keep the one you saw when pairing and refuse any other later), instead of checking it the usual way.
- **Origin.** A device that isn't a browser can leave the `Origin` header out. If it sends one, it must be `https://` followed by the host and port it connected to.
- Send the first message within ten seconds, or Varys closes the connection.

JSON messages are text frames; audio and pictures are binary frames whose first byte says what they are.

## 3. Pair once, then say hello

The first time, send the code and a name of 1 to 40 characters:

```json
{ "type": "pair", "pairingToken": "<code>", "name": "Kitchen" }
```

Varys answers:

```json
{ "type": "paired", "deviceId": "…", "name": "Kitchen", "deviceToken": "<token>" }
```

Keep `deviceToken` secret; it is the device's only key. Every later connection starts with it instead:

```json
{ "type": "hello", "deviceToken": "<token>" }
```

and Varys answers `{ "type": "welcome", "deviceId": "…", "name": "Kitchen" }`.

When Varys says no, it sends `{ "type": "rejected", "reason": "…" }` and closes with code 4003. The reasons are `invalid-pairing-code` (wrong, used or expired code) and `unknown-device` (the device was removed, so pair it again).

## 4. Say what it has

After connecting, and whenever it changes:

```json
{ "type": "status", "camera": true, "microphone": true, "speaker": true }
```

`speaker` is optional; `false` means the device can't play anything, so Varys never talks through it. The console shows the device with what it sends, and Varys uses it in its place as a microphone, camera or speaker like any other device (`varys use`).

## 5. Camera

Send each picture as a binary frame: the byte `1`, then a JPEG of at most 1 MB.

Varys keeps the newest picture and uses at most ten a second; one or two a second is plenty for seeing who is there. A camera that sent nothing for ten seconds counts as having no picture.

## 6. Microphone and speaker

### Plain audio

For a device that can't make a WebRTC call, audio goes over the same socket as plain samples.

1. Say how, once:

   ```json
   { "type": "audio", "sampleRate": 16000, "speaker": true, "echoCancelling": false }
   ```

   `sampleRate` is anything from 8000 to 48000 samples a second, the same both ways; 16000 is all Varys needs to hear well.

2. Send what the microphone hears as binary frames: the byte `2`, then 16-bit signed little-endian samples, one channel, at that rate. Send them as they are recorded, for example every 20 ms, and at most one second in one frame.

3. With `"speaker": true`, Varys sends its speech the same way, as it should be played: in real time while it talks, starting with a little silence, and nothing at all in its pauses. Play what arrives with a small buffer (about 100 ms) and silence when nothing comes. If the device falls more than half a second behind, Varys drops speech rather than piling it up.

4. `echoCancelling: true` only when the microphone can't hear the speaker: headphones, or a speakerphone that cancels echo itself. Otherwise Varys doesn't listen to this device while it talks through it, so it never takes its own voice for yours, and you can't talk over it there.

A new `audio` message starts over, and replaces a WebRTC call.

### A WebRTC call

Browsers make a call instead: `{ "type": "call-offer", "callId": 1, "sdp": "…" }` with every ICE candidate in the offer, and Varys answers `{ "type": "call-answer", "callId": 1, "sdp": "…" }`. Audio is Opus at 48 kHz both ways. The sensor page does this ([src/sensors/page/call.ts](../src/sensors/page/call.ts)). A device that can make a call should: it brings echo cancelling and copes better with a poor network.

## 7. Staying connected

- **Removed.** When the device is removed in the console, Varys sends `{ "type": "revoked" }` and closes with code 4001. Forget the token.
- **Connected twice.** When the same device connects again, Varys closes the older connection with code 4002.
- **Bad messages.** Messages Varys can't read are dropped; after twenty it closes the connection.
- **Network gone.** Connect again with `hello`, waiting a few seconds between tries, and send `status` and `audio` again.

## The computer itself

On a Mac, Linux or Windows computer, Varys hears and speaks through the computer's own microphone and speakers without any of this; see the README.

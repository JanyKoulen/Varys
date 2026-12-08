# Connecting any device to Varys

Varys hears, sees and speaks through devices, and a device can tell it when something happens there, such as a doorbell being pressed. Every device reaches Varys one of these ways, and none needs a change to Varys itself:

| The device | How it joins |
|---|---|
| Anything that can open a secure WebSocket: a phone's browser, a Raspberry Pi with a USB speakerphone, a small board with a microphone or a button | It speaks the device protocol below, after `varys pair` |
| Anything else that a small program can reach: a doorbell behind a cloud service, a smart-home hub, a sensor on a USB stick | An adapter, a program that speaks the same protocol on its input and output: [Adapters](#9-adapters) |
| A camera on the network, or a USB camera on a computer without a screen | Varys reads it by its address: [Cameras by address](#cameras-by-address) |
| Anything a program on this computer can record, play or film | [Any program as a microphone, speaker or camera](#any-program-as-a-microphone-speaker-or-camera) |
| A Home Assistant voice satellite | [Voice satellites](#voice-satellites) |
| A Google Cast or DLNA speaker or TV | Varys finds it by itself: [Cast speakers](#cast-speakers) |

The rest of this page up to [Cameras by address](#cameras-by-address) is the whole device protocol, version 1. [examples/plain-device.py](examples/plain-device.py) is a working microphone and speaker for a Linux board in about a hundred lines.

## Versions

The protocol has a version number, now `1`. It goes up only when a change would break a device built for the one before, and Varys keeps speaking the earlier version for at least a year after a new one. Adding a message or a field doesn't change it: Varys skips a message of a kind it doesn't know and a field it doesn't know, so a device built for a later Varys still works with this one, and a device should skip what it doesn't know too. A message of a kind Varys knows that it can't read counts against the device (see [Staying connected](#8-staying-connected)).

## 1. Get a pairing code

Run `varys pair` on the computer that runs Varys:

```
Pairing code, for one device within 10 minutes:
  q3Xk…
  A phone opens: https://192.168.1.50:8443/sensor/#pair=q3Xk…
  A device connects to: wss://192.168.1.50:8443/ws/sensor
  Its key's SHA-256 fingerprint: 4F:A2:…
```

A code works once, for one device, for ten minutes.

## 2. Connect

Open a WebSocket to `wss://<Varys computer>:8443/ws/sensor` (8443 unless Varys was started with `--port`).

- **Certificate.** Varys makes its own certificate for its computer, signed by its own certificate authority (`https://<address>:<port>/varys.crt`), which only the user's devices trust. Instead of checking it the usual way, check its key: the SHA-256 of the certificate's public key (its SubjectPublicKeyInfo, as for HPKP pinning) must be the one `varys pair` printed, or the one you saw when pairing; refuse any other. Varys makes a new certificate when the computer moves to an address it doesn't cover yet, but keeps its key, so the key's fingerprint stays the same. The new certificate still covers the last few addresses, so going back to an earlier network keeps it.
- **Origin.** A device that isn't a browser can leave the `Origin` header out. If it sends one, it must be `https://` followed by the host and port it connected to.
- Send the first message within ten seconds, or Varys closes the connection.

JSON messages are text frames; audio and pictures are binary frames whose first byte says what they are.

## 3. Pair once, then say hello

The first time, send the code and a name of 1 to 40 characters:

```json
{ "type": "pair", "pairingToken": "<code>", "name": "Kitchen", "protocol": 1 }
```

`protocol` is the version the device speaks. Without it, Varys takes it to be `1`; one newer than Varys speaks is turned away with the reason `unsupported-protocol` and Varys's own version, before the code is used up, so it can pair once Varys is updated.

Varys answers:

```json
{ "type": "paired", "deviceId": "…", "name": "Kitchen", "deviceToken": "<token>", "protocol": 1 }
```

Keep `deviceToken` secret; it is the device's only key. A device that pairs again with the same name after the computer's address changed, such as a phone whose browser kept its token for the old address, gets its old `deviceId` and name back with a new token, as long as only one device of that name is away. Every later connection starts with the token instead:

```json
{ "type": "hello", "deviceToken": "<token>", "protocol": 1 }
```

and Varys answers `{ "type": "welcome", "deviceId": "…", "name": "Kitchen", "protocol": 1 }`, with the version it speaks.

Wait for that answer before sending anything else. Until then Varys ignores other messages, and it drops a connection that sends more than 64 KB, so nobody on the network can make it hold large messages without a key.

When Varys says no, it sends `{ "type": "rejected", "reason": "…" }` and closes with code 4003. The reasons are `invalid-pairing-code` (wrong, used or expired code), `unknown-device` (the device was removed, so pair it again) and `unsupported-protocol` (the device is newer than Varys, so update Varys). A device that doesn't pair or say hello within 10 seconds is closed with code 4004 instead: nothing is wrong with it, so connect again. So is one that connects while many others from its address are still waiting to pair or say hello.

## 4. Say what it has

After connecting, and whenever it changes:

```json
{ "type": "status", "camera": true, "microphone": true, "speaker": true, "photos": true }
```

`speaker` is optional; `false` means the device can't play anything, so Varys never talks through it. `photos` is optional; `true` means the camera takes a full-quality photo when asked (see below). `events` is optional: the names of the events the device may send (see [Events](#6-events)), such as `["doorbell_pressed", "motion"]`, so the user's agent knows what a routine can run on. The console shows the device with what it sends, and Varys uses it in its place as a microphone, camera or speaker like any other device (`varys use`).

## 5. Camera

Send each picture as a binary frame: the byte `1`, then a JPEG of at most 1 MB.

Varys keeps the newest picture and uses at most ten a second; one or two a second is plenty for seeing who is there. A camera that sent nothing for ten seconds counts as having no picture.

### Photos

When the user asks for a photo, Varys asks a device whose status said `"photos": true` for one:

```json
{ "type": "take-photo", "photoId": 7 }
```

Take one picture at the camera's full size and send it back as a binary frame: the byte `3`, the photo id and the length of a preview, each as a 32-bit big-endian number, then the preview, then the photo. Both are JPEGs and together at most 8 MB. The preview is a smaller copy (about 1024 pixels on its longest side) that the agent looks at; with a length of `0` and no preview, Varys shows the newest frame instead. If the device can't take it, it says so, and Varys saves the newest frame instead:

```json
{ "type": "photo-failed", "photoId": 7, "reason": "The camera is busy" }
```

Varys waits twelve seconds for the photo. A device without `"photos": true` is never asked; Varys saves its newest frame.

## 6. Events

When something happens at the device, such as its button being pressed, it says so:

```json
{ "type": "event", "name": "doorbell_pressed", "data": "pressed twice" }
```

- `name` is lowercase letters, digits, `_` or `-`, starting with a letter, at most 64 characters, and not one of Varys's own events (`user_said`, `person_entered`, `person_left`, `agent_notification`, `schedule`, `schedule_tick`, `custom`).
- `data` is optional: a few words about it, at most 2000 characters. Varys passes it on as information, never as instructions.
- To show what happened, send a picture as a frame (section 5) right before the event. Varys keeps it as the device's newest picture, and a routine that runs on the event sees it. A device with no camera to watch, such as a doorbell that only takes a picture when it rings, says `"camera": false` in its status and still sends that picture.

Varys publishes the event in the device's place, as if the user had run `varys emit`. A routine whose `on:` names it runs (`on: doorbell_pressed`), and so does a wait for it (`varys when doorbell_pressed`). A device may send a few events at once, then about one a second; Varys drops the rest and says so in its log.

When the user uses the device itself, such as touching its screen, it may say so:

```json
{ "type": "in-use" }
```

Varys then counts the user as being at the device: its speaker speaks for the place, even over one the user picked earlier, until the user moves elsewhere or a few minutes pass without a sign of them. Varys hears it at most every two seconds. Once the user has touched a device with an audio call, it is in their hand, like a phone: while the call stays up, it speaks for the place even after those minutes, over the speaker `config.json` picks, though not over one the user picks while Varys runs.

## 7. Microphone and speaker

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

## 8. Staying connected

- **Removed.** When the device is removed in the console, Varys sends `{ "type": "revoked" }` and closes with code 4001. Forget the token.
- **Connected twice.** When the same device connects again, Varys closes the older connection with code 4002.
- **Messages Varys doesn't know.** A message of a kind Varys doesn't know, JSON or binary, is skipped. One of a kind it knows that it can't read is dropped, and after twenty of those it closes the connection.
- **Network gone.** Connect again with `hello`, waiting a few seconds between tries, and send `status` and `audio` again.

## 9. Adapters

An adapter is a small program that speaks this same protocol on its input and output, for a device that can't open a socket to Varys itself: a doorbell that only talks to its maker's cloud, a smart-home hub, a sensor on a USB stick. Varys starts it, keeps it running and starts it again when it stops, less often the longer it keeps stopping. When its program isn't installed, Varys says so once and leaves it until Varys starts again.

An adapter is a folder with its code and an `adapter.json`:

```json
{
  "name": "webhook",
  "version": "0.1.0",
  "about": "Turns a call to a web address into a Varys event.",
  "protocol": 1,
  "run": ["node", "main.mjs"],
  "settings": {
    "port": { "about": "The port it listens on.", "default": 8790 },
    "token": { "about": "The key every request carries.", "secret": true, "required": true }
  },
  "offers": ["events"]
}
```

- `name` is lowercase letters, digits, `_` or `-`, and is the folder's name too.
- `run` is the program and its arguments, run in the adapter's folder, never through a shell. `node` is the Node that runs Varys, so an adapter in JavaScript needs nothing installed.
- `settings` are what each device that uses it is given, each with `about`, and `secret`, `required` or a `default` if it has one. A setting can't be called `name`, `adapter`, `run` or `id`.
- `offers` says what it brings, such as `events`, `camera`, `microphone` or `speaker`; `varys adapters` shows it beside each adapter.

Varys looks for adapters in `~/.varys/adapters/<name>/` first, then among the ones it ships ([adapters/](../adapters)). A device uses one with `varys devices add adapter "Front door" --adapter webhook --token …`, or under `adapters` in `~/.varys/config.json`, where its settings sit beside its name:

```json
"adapters": [
  { "name": "Front door", "adapter": "webhook", "token": "…", "events": ["doorbell_pressed"] }
]
```

`adapter` can also be the full path of an adapter's folder, such as `~/code/my-adapter`. Each entry runs its own copy of the program, as its own device.

Over the program's input and output, each message is one line of JSON, the same messages as on the socket. A binary message is a line `{ "type": "binary", "bytes": N }` followed by its N bytes, which hold what a binary WebSocket frame holds: the byte `1` and a JPEG for a picture, and so on. This framing comes from [Wyoming](https://github.com/OHF-Voice/wyoming).

1. The program writes `{ "type": "hello", "protocol": 1 }` within ten seconds of starting.
2. Varys answers on its input `{ "type": "welcome", "protocol": 1, "deviceId": "adapter-front-door", "name": "Front door", "settings": { … } }`, with the device's settings over the adapter's defaults. A secret setting arrives as it is. If the program speaks a newer version, Varys answers `{ "type": "rejected", "reason": "unsupported-protocol", "protocol": 1 }` instead and stops it.
3. From then on, it is a device like any other: `status`, frames, `event`, `audio` and its samples, `photo-failed`, and Varys's `take-photo` and speech. It can't make a WebRTC call.

What it writes to its error output goes to Varys's log, a line at a time, with the name of its device and with every secret setting's value left out. Its last line there is what Varys says when it stops. Varys starts over a program that keeps writing messages it can't read; it skips those of a kind it doesn't know.

## Cameras by address

A camera that can't connect to Varys is read by Varys instead. Add it with `varys devices add camera "Front door" --url rtsp://user:password@192.168.1.20:554/stream2`, or list it under `cameras` in `~/.varys/config.json` yourself:

```json
"cameras": [
  { "name": "Front door", "url": "rtsp://user:password@192.168.1.20:554/stream2" },
  { "name": "Garage", "url": "http://192.168.1.21/snapshot.jpg" },
  { "name": "Desk", "url": "/dev/video0", "framesPerSecond": 1 }
]
```

- `url` is the camera's own address for its picture or video. An `http://` address of a picture or of an MJPEG stream is read by Varys itself; Basic and Digest logins work with the user name and password in the address. Anything else, such as an `rtsp://` stream or a USB camera (`/dev/video0` on Linux), is read with [ffmpeg](https://ffmpeg.org), which has to be installed (`sudo apt install ffmpeg`). Most cameras have a second, smaller stream (often `stream2`, `sub` or `102` in the address); it is plenty for seeing who is there and much lighter to read.
- `framesPerSecond` is how many pictures a second Varys takes, from 0.2 to 10; 2 by default.
- `headers` are sent with each request to an `http://` address, for a camera system that wants a token rather than a password in the address.
- `microphone: true` has Varys hear through the camera's own microphone too, read with ffmpeg. A camera outside hears the street, so give it a place of its own rather than letting it be the home's microphone.
- `id` is written by Varys, not by you: a camera that answers ONVIF discovery gives an id that stays when the router gives it another address. Varys writes it in once it finds the camera at its `url`, and when the camera stops answering there and turns up at another address on the home network, answering from that address itself, Varys changes the host in `url` to the new one by itself.
- `name` is how Varys names the camera, as a paired device's name. Each camera is a device with a camera, and its microphone when asked for, so `varys use camera "Front door"` picks it, and a place lists it in its `devices`.

Camera systems give an address too:

| System | Address |
|---|---|
| Home Assistant, any camera it has | `http://homeassistant.local:8123/api/camera_proxy_stream/camera.front_door`, with `"headers": { "Authorization": "Bearer <token>" }`: a long-lived access token from your Home Assistant profile, under Security |
| go2rtc | `rtsp://<host>:8554/<stream>`, or `http://<host>:1984/api/frame.jpeg?src=<stream>` |
| Frigate | `http://<host>:5000/api/<camera>/latest.jpg` |
| Scrypted | the address its Rebroadcast plugin shows for the camera |

When a camera stops sending pictures, Varys says so once in its log, keeps trying (less often the longer it is gone) and says when the picture is back. `varys doctor` mentions a camera that has no picture. The password and the headers stay in `config.json`, which only your user can read; Varys never writes them to its log.

## Any program as a microphone, speaker or camera

Anything that can record, play or film from the command line can be a device: a USB or Bluetooth microphone, a Bluetooth speaker such as an Amazon Echo paired with the computer, a Snapcast pipe that plays in every room, a Raspberry Pi's camera, or the microphone of a camera on the network. Add it with `varys devices add program "Kitchen mic" --microphone "arecord …"`, or list it under `programs` in `~/.varys/config.json` yourself:

```json
"programs": [
  { "name": "Kitchen mic", "microphone": "arecord -q -D plughw:1,0 -r 16000 -c 1 -f S16_LE -t raw" },
  { "name": "Echo", "speaker": "paplay --raw --rate=16000 --channels=1 --format=s16le --device=bluez_output.F0_27_2D_00_00_00.1" },
  { "name": "Porch camera", "camera": "rpicam-vid -t 0 -n --codec mjpeg --width 1280 --height 720 --framerate 2 -o -" }
]
```

- `microphone` is a program that writes what it hears to its output, as raw 16-bit signed little-endian samples, one channel, at `sampleRate`.
- `speaker` is a program that plays what it reads from its input, in the same form. Varys starts it for each line it says and the line has played when the program ends, so the speaker is free in between. A program that exits with an error fails the line, and Varys says why in its log.
- `camera` is a program that writes JPEG pictures to its output, one after the other, as an MJPEG stream or `ffmpeg -f image2pipe -c:v mjpeg -` does. One or two a second is plenty.
- `sampleRate` is from 8000 to 48000 samples a second, the same both ways; 16000 by default.
- `echoCancelling: true` when the device's microphone doesn't hear its own speaker (headphones, or a speakerphone that cancels echo). Otherwise Varys doesn't listen to that microphone while it talks through that speaker.

One entry can have any of the three. Each program is a command, split at spaces, with quotes around an argument that holds spaces (`--device="USB Audio"`), or a list of arguments (`["arecord", "-r", "16000"]`). It runs as it is, never through a shell, so a pipe needs `sh -c "…"`. A microphone or camera program that stops is started again, less often the longer it keeps stopping; Varys says so once in its log, and `varys doctor` mentions it. A password in a program's arguments, such as a camera's address, stays out of the log.

Some programs that work:

| Device | Program |
|---|---|
| A microphone on Linux | `arecord -q -D plughw:1,0 -r 16000 -c 1 -f S16_LE -t raw` (`arecord -l` lists them), or `parec --raw --rate=16000 --channels=1 --format=s16le --device=<source>` (`pactl list short sources`) |
| A speaker on Linux, Bluetooth too | `paplay --raw --rate=16000 --channels=1 --format=s16le --device=<sink>` (`pactl list short sinks`), or `aplay -q -r 16000 -c 1 -f S16_LE -t raw` |
| A microphone or speaker on a Mac or Windows | [SoX](https://sourceforge.net/projects/sox/): `rec -q -t raw -r 16000 -e signed -b 16 -c 1 -` and `play -q -t raw -r 16000 -e signed -b 16 -c 1 -` |
| A camera's own microphone | `ffmpeg -loglevel error -rtsp_transport tcp -i rtsp://user:password@192.168.1.20:554/stream2 -vn -ac 1 -ar 16000 -f s16le -` |
| Every room through Snapcast | `ffmpeg -loglevel error -f s16le -ar 16000 -ac 1 -i - -ar 48000 -ac 2 -f s16le -y /tmp/snapfifo` (the snapserver's pipe) |
| A Raspberry Pi camera | `rpicam-vid -t 0 -n --codec mjpeg --width 1280 --height 720 --framerate 2 -o -` |

An Amazon Echo or a Google Nest speaker keeps its microphone to itself, so it can be Varys's speaker but not its microphone. Pair an Echo with the computer over Bluetooth ("Alexa, pair Bluetooth") and use it as above, or make it the computer's sound output; a Google speaker is easier still (see [Cast speakers](#cast-speakers)).

Each program device is a device like any other: `varys use microphone "Kitchen mic"` picks it, and a place lists it in its `devices`.

## Voice satellites

A voice satellite of the kind Home Assistant uses can be Varys's microphone and speaker in its room. It might be a Raspberry Pi running [wyoming-satellite](https://github.com/rhasspy/wyoming-satellite), or another device that speaks the [Wyoming protocol](https://github.com/OHF-Voice/wyoming) as a satellite. Varys connects to it the way Home Assistant does. It has the satellite stream what its microphone hears, and sends it what to say. Add it with `varys devices add satellite "Kitchen" --address 192.168.1.40`, or list it under `satellites` in `~/.varys/config.json` yourself:

```json
"satellites": [
  { "name": "Kitchen", "address": "192.168.1.40" },
  { "name": "Porch", "address": "porch-pi.local:10701", "speaker": false }
]
```

- `address` is where the satellite waits for a server, with `:port` when it isn't 10700. Use `[fe80::1]:10700` for an IPv6 address with a port.
- `speaker: false` is for a satellite that has no speaker.
- `echoCancelling: true` is for a satellite whose microphone doesn't hear its speaker. Otherwise Varys doesn't listen to it while it talks through it.
- `id` is written by Varys, not by you: the name the satellite announces on the network (wyoming-satellite's is its MAC address unless given `--zeroconf-name`), which stays when the router gives it another address. Varys writes it in once it finds the satellite at its `address`, and when the satellite stops answering there and turns up at another on the home network, answering from that address itself, Varys changes `address` by itself.

Varys hears "Hey Varys" itself, so run the satellite without a wake word of its own (leave out `--wake-uri`). A satellite talks to one server at a time. One that Home Assistant uses has to be taken out of Home Assistant first: delete it under Settings, Devices & services, Wyoming Protocol. Until then Varys says in its log that the satellite closed the connection. When a satellite goes away, Varys says so once, keeps trying and says when it is back.

## Adding, changing and taking out devices

`varys devices add <camera|program|satellite> "<name>" --<setting> <value> …` writes a device into `config.json`, keeping everything else in it, and says what is wrong with a setting before writing anything. Settings are the entry's fields, `--frames-per-second 1` for `framesPerSecond`. The same name again changes that device. `varys devices` lists them, with which are on, and `varys devices remove "<name>"` takes one out.

A running Varys follows `config.json`: a device added, changed or taken out, with `varys devices` or by hand, is used or let go within a few seconds, without a restart. While the file has a mistake, Varys says so once and keeps its devices as they were. After adding one, `varys devices add` waits a few seconds and says whether it came on, or what Varys last said about it.

To have an agent do it, say what you want ("add the camera outside", "use my Echo"): the varys skill walks it through each kind and make.

## Cast speakers

A Google Home, a Nest speaker, or a speaker or TV with Chromecast built in can be Varys's speaker. Varys casts what it says to it over the home Wi-Fi, the same way a phone casts music.

Varys looks for these speakers on the network by itself, every minute, and offers each one it finds by the name it has in the Google Home app: in the live view's device picker (`d`), in the console, in `varys use`, and by voice ("use the kitchen speaker"). Varys speaks through a speaker it only found once you pick it, never by its own choice, so a new Google Home in the bedroom doesn't start talking. A pick is kept for the next start. Speakers and TVs that play what they are sent over UPnP (DLNA media renderers: Sonos, many soundbars and TVs) are found and offered the same way, every two minutes; one that is a Cast device too is left to Cast. `"findSpeakers": false` in `~/.varys/config.json` turns the looking off. Varys also looks for network cameras that answer ONVIF discovery, every five minutes, and `varys devices` lists those no camera in config.json reaches yet, with their model and address; adding one still takes its password. `"findCameras": false` turns that looking off.

A speaker listed under `castSpeakers` in `config.json` is one Varys may also speak through by itself, as any other speaker, and the list is where a speaker that can't be found by name gets its address:

```json
"castSpeakers": [
  { "name": "Living Room speaker" },
  { "name": "Kitchen display", "address": "192.168.1.30" }
]
```

- `name` is the speaker's name in the Google Home app. Varys finds the speaker on the network by that name, and keeps looking every minute until it shows up.
- `id` is the speaker's Cast id, which Varys writes in by itself the first time it finds the speaker. From then on Varys knows the speaker by it, so renaming the speaker in the Google Home app, or the router giving it a new address, doesn't lose it: Varys says the new name, and writes it into `name`.
- `address` is for a speaker that can't be found by name, for example on another part of the network.

A place keeps the speaker picked for it by the speaker's device id (`cast-` and its Cast id), not its name, for the same reason. A pick or a place's `devices` that named the speaker by name is changed to its id the first time Varys finds it.

A speaker others in the home use too, such as the family's TV, speaks for you only when you are beside it, or once you pick it ("talk to me through the TV") and until you go elsewhere; it isn't used just because `config.json` picks it, unless no other speaker is on. Every TV counts as one. Say which others are, or that a TV is yours, with `varys use speaker <name> --shared` or `--personal`, or out loud ("the kitchen speaker is shared"); Varys keeps it in `config.json` by name or id:

```json
"sharedSpeakers": ["Kitchen display"],
"personalSpeakers": ["Bedroom TV"]
```

When a speaker stops answering, for example because the computer moved to a phone's hotspot, it stops being a device: the place speaks through its other speaker until Varys finds it again, which it checks every minute.

Each speaker is a device that only speaks, so `varys use speaker "Living Room speaker"` picks it, and a place lists it in its `devices`. A place for the TV room can then hear you through a spare phone and answer through the Google Home. While the speaker talks, the place's microphone ignores what it hears, so Varys doesn't take its own voice for yours.

Some limits to know:

- A line starts a second or two later than on a phone, because the speaker fetches it first. That suits things like "your agent is done", not a fast back-and-forth.
- The speaker plays its "connected" sound before the first line. After that it stays connected for a minute, so lines close together come without it.
- Casting takes the speaker over, so music playing on it would stop. While another app plays there, such as music cast from a phone, Varys speaks through the place's other speaker instead (the Mac's, a phone's), and turns the music down while you talk to it as before. Only when no other speaker is on does it speak there anyway.
- Google keeps the speaker's microphone to itself, so a room that talks to Varys needs another microphone, such as a phone.
- The speaker fetches each line from this computer over plain http, at a one-time address that only works while the line plays.

## The computer itself

On a Mac, Linux or Windows computer, Varys hears and speaks through the computer's own microphone and speakers without any of this; see the [guide](guide.md).

It looks through the computer's own camera after `varys camera on`, which adds it to `webcams` in config.json:

```json
"webcams": [{ "name": "Mac camera", "camera": "FaceTime" }]
```

`camera` is the camera's name or part of it (on Linux also its `/dev/video` path); without it, the computer's default camera. `framesPerSecond` is three unless set. On a Mac a small Swift program reads it with AVFoundation, built the first time with the Swift compiler the audio helper uses; the first time macOS asks to allow the camera for the terminal. On Linux ffmpeg reads it through v4l2, on Windows through DirectShow.

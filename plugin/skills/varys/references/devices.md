# Adding a device

Contents: how to walk the user through it; which way each kind of device joins (phones, Google
and Amazon speakers, other speakers, headphones and microphones, cameras of every make, camera
systems such as Frigate, a microphone in another room, voice satellites, Snapcast, anything else
through an adapter); changing what Varys does with it afterwards.

When the user wants Varys to use a device of theirs ("use my Alexa", "add the camera outside",
"Varys should hear me in the kitchen"), walk them through it one step at a time. Do the steps
yourself; ask only for what you can't find out, such as a password or which button to press;
check it works; then say in a sentence what Varys does with it now. Any make can work: what
matters is how the device lets others in.

1. **Find out what it is and what it's for:** its make or model, whether Varys should hear
   through it, see through it or speak through it, and which room it's in.
2. **Pick the way it joins** from the list below. Be honest when a device keeps something to
   itself: an Amazon Echo's or a Google speaker's microphone can't be used, only its speaker.
3. **Add it.** `varys devices add <kind> "<name>" --setting value …` writes it into
   `~/.varys/config.json` and a running Varys uses it within seconds, no restart. The reply says
   whether it came on, or what Varys last said about it (a wrong password, nothing at that
   address); fix that and run the same line again, which changes it. `varys devices` lists
   them, `varys devices remove "<name>"` takes one out. docs/devices.md in the Varys folder has
   every setting. Never print a password back to the user.
4. **Use it.** `varys use <mic|camera|speaker> "<name>"` makes Varys use it rather than another.
5. **Check and say.** `varys doctor` while Varys runs, then tell the user what changed and offer
   what they may want differently (see the end).

## Which way each device joins

- **The computer's own camera** (a Mac's FaceTime camera, a USB webcam, an iPhone nearby as a
  Continuity Camera). `varys camera on`, or `varys camera on "<part of its name>"` for another
  one; `varys camera` lists them, `varys camera off` stops it. No browser tab needed. A Mac asks
  once to allow the camera for the terminal; Linux and Windows need ffmpeg.
- **A phone or tablet, any make.** The console's Add a phone, then scan the QR code on the same
  Wi-Fi. It hears, sees and speaks. A spare old phone is the easiest microphone for another room.
- **Google Home, Nest speakers, a TV or speaker with Chromecast.** Varys finds them by itself,
  and `varys devices` lists those not in use yet with the line to use each:
  `varys use speaker "<its name in the Google Home app>"`. One that is new to the home, plugged
  in after Varys first ran, Varys offers out loud once, right after a conversation, and
  remembers the answer (`~/.varys/known-devices.json`). Speaker only. Varys keeps it by its
  Cast id, so renaming it in the Google Home app doesn't lose it.
- **Amazon Echo (Alexa).** Speaker only, over Bluetooth. The user says "Alexa, pair Bluetooth"
  and pairs it in the computer's Bluetooth settings. Made the computer's sound output, Varys
  speaks through it with everything else the computer plays. For Varys alone, on Linux, find
  its sink with `pactl list short sinks` and add
  `varys devices add program "Echo" --speaker "paplay --raw --rate=16000 --channels=1 --format=s16le --device=<sink>"`.
  It must stay in Bluetooth range of the computer.
- **Speakers and TVs that play over DLNA** (Sonos, many soundbars and TVs without Chromecast).
  Varys finds them by itself like Cast speakers (`varys devices`, offered when new);
  `varys use speaker "<its name>"`. Speaker only. A TV that is a Cast device too stays a Cast
  device.
- **Other speakers** (a HomePod). If the computer can play to it, by Bluetooth, AirPlay from a
  Mac or a cable, make it the computer's sound output. Otherwise there is no open way in yet;
  say so.
- **Headphones, speakerphones, USB or Bluetooth microphones on the computer.** Varys hears and
  speaks through whatever the computer's sound settings use, and follows them as they change,
  so the user picks one there. On Linux one can also be Varys's alone, as a program:
  `varys devices add program "Desk mic" --microphone "parec --raw --rate=16000 --channels=1 --format=s16le --device=<source>"`
  (`pactl list short sources`). Headphones keep Varys from hearing itself.
- **A camera on the network** (Reolink, Hikvision, Dahua, Amcrest, Tapo, UniFi and most others).
  `varys devices add camera "Front door" --url "<address>"`. `varys devices` lists the cameras
  Varys found on the network that aren't added yet, with their model and IP address; otherwise
  ask for its IP address (the router's or the camera app's device list). Ask for its user name
  and password. A camera new to the home Varys offers out loud after a conversation; on a yes,
  Varys's own agent is asked to do these steps. The smaller second
  stream is plenty:
  - Reolink: `rtsp://user:password@IP:554/h264Preview_01_sub`
  - Hikvision: `rtsp://user:password@IP:554/Streaming/Channels/102`
  - Dahua, Amcrest: `rtsp://user:password@IP:554/cam/realmonitor?channel=1&subtype=1`
  - Tapo: `rtsp://user:password@IP:554/stream2`, with the camera account made in the Tapo app
  - UniFi Protect: switch RTSP on for the camera in Protect and use the address it shows
  - Others: the camera's manual or its ONVIF settings give the RTSP address; a snapshot address
    (`http://…/snapshot.jpg`) works too.
  `rtsp://` needs ffmpeg on the computer (`brew install ffmpeg`, `sudo apt install ffmpeg`).
  Cloud-only cameras (Ring, Nest cameras, Arlo, Blink) have no address of their own; they work
  only through a bridge that gives one, such as Scrypted, or Home Assistant (below).
- **A camera's own microphone.** Add `--microphone true` to the camera (it needs ffmpeg).
- **Home Assistant's cameras**, whatever their make:
  `varys devices add camera "Front door" --url http://homeassistant.local:8123/api/camera_proxy_stream/camera.front_door --headers '{"Authorization":"Bearer <token>"}'`,
  with a long-lived access token the user makes in their Home Assistant profile, under
  Security, and the camera's entity id from Home Assistant.
- **Doorbells, motion and door sensors, locks, anything Home Assistant has:** its events reach
  Varys through the Home Assistant adapter, `varys devices add adapter "Front door" --adapter home-assistant --url http://homeassistant.local:8123 --token <token> --camera camera.front_door`;
  see [home-assistant.md](home-assistant.md), Events from the home.
- **Frigate, go2rtc or Scrypted already running.** Use their stream: go2rtc
  `rtsp://<host>:8554/<stream>` or `http://<host>:1984/api/frame.jpeg?src=<stream>`, Frigate
  `http://<host>:5000/api/<camera>/latest.jpg`, Scrypted's Rebroadcast address.
- **A USB camera on a computer without a screen:** `--url /dev/video0`. On a computer with a
  screen, the console's camera is simpler.
- **A Raspberry Pi or small board in another room** as microphone and speaker: it pairs with a
  code from `varys pair`, and docs/examples/plain-device.py in the Varys folder is a working
  one. On the computer Varys runs on, a Pi camera is
  `varys devices add program "Porch" --camera "rpicam-vid -t 0 -n --codec mjpeg --framerate 2 -o -"`.
- **A voice satellite** (a Raspberry Pi running wyoming-satellite, or another Home Assistant
  voice satellite that speaks Wyoming): microphone and speaker in its room.
  `varys devices add satellite "Kitchen" --address <its IP>` (add `:port` if it isn't 10700).
  It talks to one server at a time, so if Home Assistant uses it, the user deletes it in Home
  Assistant first (Settings, Devices & services, Wyoming Protocol). It should run without a wake
  word of its own, because Varys hears "Hey Varys" itself. If the reply says it closed the
  connection, Home Assistant still has it.
- **Every room at once through Snapcast:**
  `varys devices add program "Whole house" --speaker "ffmpeg -loglevel error -f s16le -ar 16000 -ac 1 -i - -ar 48000 -ac 2 -f s16le -y /tmp/snapfifo"`.

- **Anything else:** a doorbell or camera only its maker's cloud reaches, a hub, a button, a
  sensor: an adapter, a small program Varys runs; `varys adapters` lists them. When none fits,
  write one; see [adapters.md](adapters.md).

## Changing what Varys does with it

Once it's on, say what Varys now does ("I'll speak through the Echo from now on") and offer
the change the user may want:

- **Which device, when there are several:** `varys use`, or `auto` to let Varys pick one that
  is on. The user can also say it: "speak from the TV", "listen through the garage phone",
  "back to the computer" as "speak from the computer". A routine can run `varys use` too,
  e.g. the TV room speaker when someone walks in there in the evening.
- **A camera outside, or a room of its own:** give it its own place (see
  [setup.md](setup.md), Places), e.g. `"outside": { "devices": ["Front door"] }`, so someone
  walking past outside isn't taken for the user being home, and routines with `place: outside`
  can say "someone's at the door".
- **What happens when it sees or hears something:** a routine; see [routines.md](routines.md).

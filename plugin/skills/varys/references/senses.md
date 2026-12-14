# What Varys senses

Varys senses through each place's microphone and camera (the computer's or a paired phone's).
Use this page rather than Varys's source.

## What it notices

- **Speech.** "Hey Varys", or clear speech close to the microphone, gets its attention. You get
  the user's words as a transcript, which can be misheard.
- **People.** A model on the computer checks the camera a few times a second for a person and
  fires `person_entered` and `person_left`, for anyone. `now` says whether someone is in view,
  since when, and, once Varys knows the user's face, whether it is them, and names anyone whose
  face the user asked Varys to remember.
- **Light.** `lights_on` when a camera's picture jumps from dark to bright.
- **Everyday things.** The same model knows the 79 other kinds of the COCO dataset, such as
  `cat`, `dog`, `bird`, `car`, `bicycle`, `cup`, `bottle`, `cell_phone`, `laptop`, `book`,
  `chair`, `couch`, `dining_table` and `tv`. `now` lists the ones in view. While a `when` or a
  routine's `on:` names one, Varys fires `<thing>_appeared` when one comes into view, or one
  more joins those there, and `<thing>_gone` when no frame has shown one for ten seconds.
  What is already in view when the camera starts, or when the wait begins, doesn't fire it:
  check `now` first. It knows what is in view, not where: for "on the table" or "by the
  door", wait with `see` (below).
- **Sounds.** A model on the computer listens for ten sounds all the time: `doorbell`, `knock`,
  `smoke_alarm`, `alarm_clock`, `phone_ringing`, `baby_crying`, `dog_barking`, `cat_meowing`,
  `glass_breaking` and `siren`. It listens for any other everyday sound of its 527, by its name
  in snake_case (`microwave_oven`, `vacuum_cleaner`, `water_tap`), while a `when` or a
  routine's `on:` names it. Each one heard is an event. `<sound>_stopped`, such as
  `music_stopped` or `dog_barking_stopped`, fires once a sound that went on has not been
  heard for about 30 seconds: "tell me when the dog stops barking".
- **Anything else in view:** call `look` and judge the frame yourself. To be told when it
  shows ("tell me when the package is at the door", "when the garage door is open"), call
  `when` with `see` in a few words and the place whose camera shows it. Varys looks once
  right away, then each time the picture there changes and settles, at most every 30 seconds,
  asking its own agent whether that one frame shows it: a small run each time, so for a thing
  the model knows, `<thing>_appeared` is free. The wait is named `seen_` and its words, such
  as `seen_package_by_front_door`, and like any wait it can take `say` and `action`.
- **The computer's screen.** When the user talks to Varys, it reads what the screen shows them,
  through Accessibility on a Mac, UI Automation on Windows and X's own tools on a Linux
  desktop with X11 (`xprop`, `xclip`; not Wayland): the app in front, its window (on a Mac
  also its page), the selected text and what they just copied. Each spoken turn gets it, and
  `now` gives it too. Password managers' copies and password fields are never read, and
  nothing is kept: the next read replaces it.

## "This" and "that"

At the computer, "summarize this" or "send that to Anna" usually means the selected text, else
the window in front or what was just copied: it is in the turn's background or `now`. When the
user is away from the keyboard, or shows a camera something ("what's this?"), `look` through
the camera they are at: `spoke` gives the picture from when they asked, in case they have put
it down since, and `sharp` a full-quality still for small text such as a letter (shown, not
saved). If it is still unclear, ask.

## What it learns

It learns the user's own voice and face, and the faces of people the user names when they
ask, all kept on this computer as numbers, never as audio or pictures:

- **The user's voice.** Once Varys knows it, other voices (a TV, a guest) only get through
  with "Hey Varys".
- **The user's face.** Once Varys knows it, `now` tells the user from others.
- **Faces of people the user names**, up to 50. Only when the user asks ("this is Anna,
  remember her face", "remember Anna's face"): call `learn` with `what: "face"` and `name`
  (a first name) while that person is in front of the camera. Varys asks them to look at the
  camera, learns the one face in view that isn't the user's, and from then on `now` says
  "Varys recognizes Anna's face", and Varys fires `anna_arrived` when a camera recognizes
  Anna and hasn't seen her there in the last ten minutes, for routines and `when` ("did Anna
  come by?" is in `now` with `minutes` and recent events). Learning a name again replaces it; "forget Anna" is
  `learn` with `name` and `forget: true`. In a terminal: `varys learn --name Anna` and
  `varys learn --forget Anna`.

It picks both up by chance as it goes (the voice from "Hey Varys", the face when the user talks
near the camera, alone, at most once a minute), which can take days. When the user asks you to
learn their voice or face ("learn my voice", "remember my face"), call `learn` with `what`:
Varys says what to do (pass `say` to word it yourself, in the user's language), listens to them
talk for about ten seconds or looks at them for a few, plays a tone when it has enough, and
replaces what it knew. Then say in a few words how it went; if it didn't work, the result says
why. In a terminal, `varys learn` does both, one after the other.

`varys doctor` says how far it got with each. To forget one, delete `~/.varys/your-voice.json`
or `~/.varys/your-face.json` while Varys is stopped; the faces of the people the user named
are in `~/.varys/people.json`. `conversation.onlyYourVoice`,
`vision.faces.enabled` and `sounds.enabled` in `~/.varys/config.json` turn these off.

## What it can't do

- It keeps no audio or video recordings, so nothing can be played back. What happened lately
  (comings and goings, sounds it recognized, what was said) is in
  `~/Varys General/memory/recent.md`.
- For "what's that sound?", `now` says what the microphone hears at the moment (broad labels
  such as speech, music or typing) and the sounds it recognized in the last minute. For
  "did anyone come by while I was out?" or "did the doorbell ring?", call `now` with
  `minutes` (up to 60): it lists comings and goings, sounds and things seen, with their clock
  times. Anything older is in `recent.md`; if neither has it, say Varys can't tell.
- The camera's own checks know people, light, the user's face, the faces of people the user
  named and the COCO things above, not
  where they are or what they do. For anything else, such as a particular object, gestures
  or what the user holds up, use `look`.
- It knows by face only the user and the people the user asked it to remember.
- Pictures of the screen are taken only when asked: `watch` with `screen: true`, while the user
  shows you a task to learn.

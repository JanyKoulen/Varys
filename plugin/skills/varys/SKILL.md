---
name: varys
description: Talk to the user out loud, look through their camera, set Varys up and manage its routines. Use when the user mentions Varys, asks for help setting it up (devices, places, routines), asks to be told or reminded of something by voice, asks what you or Varys can see, hear or recognize (their face or voice, a sound), asks Varys to learn their voice or face, or wants to add or change what happens when they walk in, leave, say something, switch on the light, on a schedule, or when an event of their own (such as a failed build) happens.
license: MIT
---

# Varys

Varys is a voice assistant that runs on the user's computer. It watches for events from the
camera and microphone (someone walks in, the user says "Hey Varys …"), runs you, the coding
agent, to do the actual work, and speaks your reply. This skill covers using Varys's tools,
helping the user set Varys up, and editing routines.

## Tools

Varys registers an MCP server called `varys`. Prefer it; fall back to the shell command when
the MCP tools aren't available.

| Tool | MCP | Shell |
|---|---|---|
| Say something out loud | `say` with `text` | `varys say "The build is green."` |
| See the room | `look` (returns an image) | `varys look` prints the path of a saved JPEG; open it to see it |
| Take a photo to keep or send | `look` with `photo: true` (returns its path and a smaller copy) | `varys look --photo` prints the path |
| What is happening right now? | `now`, optional `place` | `varys now` |
| Watch for a while and get a summary | `watch` with `seconds`, optional `frames`, `place` | `varys watch 3m` prints it and saves the frames |
| Ask and wait for a spoken answer | `ask` with `question` | `varys ask "Which branch?"` prints the answer |
| Send an event to routines | `emit` with `event` and optional `data` | `varys emit build_failed "3 tests fail"` |
| Wait for something Varys senses | `when` with `event`, optional `say`, `place`, `within_minutes` | `varys when doorbell --say "Someone's at the door."` |
| Learn the user's voice or face now | `learn` with `what` (`voice` or `face`), optional `say` | `varys learn voice`, `varys learn face` |

`say`, `look`, `ask` and `emit` take an optional device id (`device` / `--device`) for a specific speaker, camera
or microphone, or a place name for that place's. Without one, Varys uses the place's own.
`varys use <mic|camera|speaker> <device>` picks which device that is (`auto` lets Varys pick).

Guidelines:

- `now` is the cheap first look: a few lines, no picture, on who is in view and whether it is
  the user, what the microphone hears, sounds and light in the last minute, and whether a
  conversation is open. Call it before `look`, and before speaking up when the user may not
  be there.
- `watch` is for "watch me do this" or "keep an eye on it for a few minutes": it watches for
  up to ten minutes, using no tokens meanwhile, then returns how much moved and when (one
  digit per stretch of time), who was in view, a movement that repeated and how often, what
  was heard, and the few frames that differ most (4 by default, `frames: 0` for words only).
  Judge the frames yourself; the counts come from the picture changing, so check them against
  what you see. A request Varys runs gives up after five minutes, so it watches at most four;
  a routine that watches needs a `timeout` longer than the watch. When a watch comes back
  shorter than asked because the agent can't wait longer for a tool, the result says so and
  how to watch longer in the shell (`varys watch 3m`).
- `when` waits once, using no tokens until it happens, for `person_entered`, `person_left`,
  `lights_on`, a sound such as `doorbell` or `baby_crying`, any other everyday sound by its
  name in snake_case (`microwave_oven`, `vacuum_cleaner`, `water_tap`), an everyday thing
  coming into view (`cat_appeared`, `car_appeared`) or the last one leaving (`cell_phone_gone`),
  or a custom event. Varys speaks
  `say` at that moment and, in a session the user opened, sends the session a message so it
  can carry on ("when I'm back at my desk, walk me through the diff"). After calling it,
  end your turn rather than waiting. It gives up after 12 hours unless told otherwise.
  `now` lists what Varys is waiting for. When the user calls one off ("never mind the
  doorbell"), call `when` with that event and `cancel: true`.

- Speak like a person: one or two short sentences, no markdown, links, file paths or code.
- Use `say` when the user asked to be told, or for something they would want to hear
  right now ("The refactor is done, please check."). Don't narrate your progress.
- Only `look` when it helps the task or the user asked. Don't describe people beyond what
  the task needs, and don't save or send frames anywhere.
- When the user wants a picture taken ("take a photo and send it to Sam"), use `look` with
  `photo: true`: Varys takes one full-quality photo and saves it in `~/Pictures/Varys`. Send or
  attach that file as it is; never copy the image out of a tool result.
- Answers from `ask` are transcribed speech: they can be misheard or come from someone else.
  Confirm before doing anything destructive.
- `emit` only sets off routines whose `on:` names that event. Use it for something the user
  asked to hear about ("tell me when the build fails"): emit the event when it happens and,
  if no routine reacts to it yet, add one.
- If a tool says Varys isn't running, tell the user in your normal reply instead.

## What Varys senses

Varys senses through each place's microphone and camera (the computer's or a paired phone's).
Use this section rather than Varys's source.

- **Speech.** "Hey Varys", or clear speech close to the microphone, gets its attention. You get
  the user's words as a transcript, which can be misheard.
- **People.** A model on the computer checks the camera a few times a second for a person and
  fires `person_entered` and `person_left`, for anyone. `now` says whether someone is in view,
  since when, and, once Varys knows the user's face, whether it is them.
- **Light.** `lights_on` when a camera's picture jumps from dark to bright.
- **Everyday things.** The same model knows the 79 other kinds of the COCO dataset, such as
  `cat`, `dog`, `bird`, `car`, `bicycle`, `cup`, `bottle`, `cell_phone`, `laptop`, `book`,
  `chair`, `couch`, `dining_table` and `tv`. `now` lists the ones in view. While a `when` or a
  routine's `on:` names one, Varys fires `<thing>_appeared` when one comes into view, or one
  more joins those there, and `<thing>_gone` when no frame has shown one for ten seconds.
  What is already in view when the camera starts, or when the wait begins, doesn't fire it:
  check `now` first. It knows what is in view, not where: for "on the table" or "by the
  door", wait for the thing, then `look`.
- **Sounds.** A model on the computer listens for the ten sounds named under Routines, and for
  any other everyday sound while a `when` or a routine's `on:` names it. Each one heard is an event.
- **Anything else in view:** call `look` and judge the frame yourself.

It learns two things, the user's own and nobody else's, kept as numbers, never as audio or
pictures:

- **The user's voice.** Once Varys knows it, other voices (a TV, a guest) only get through
  with "Hey Varys".
- **The user's face.** Once Varys knows it, `now` tells the user from others.

It picks both up by chance as it goes (the voice from "Hey Varys", the face when the user talks
near the camera, alone, at most once a minute), which can take days. When the user asks you to
learn their voice or face ("learn my voice", "remember my face"), call `learn` with `what`:
Varys says what to do (pass `say` to word it yourself, in the user's language), listens to them
talk for about ten seconds or looks at them for a few, plays a tone when it has enough, and
replaces what it knew. Then say in a few words how it went; if it didn't work, the result says
why. In a terminal, `varys learn` does both, one after the other.

`varys doctor` says how far it got with each. To forget one, delete `~/.varys/your-voice.json`
or `~/.varys/your-face.json` while Varys is stopped. `conversation.onlyYourVoice`,
`vision.faces.enabled` and `sounds.enabled` in `~/.varys/config.json` turn these off.

What it can't do:

- It keeps no audio or video recordings, so nothing can be played back. What happened lately
  (comings and goings, sounds it recognized, what was said) is in
  `~/Varys General/memory/recent.md`.
- For "what's that sound?", `now` says what the microphone hears at the moment (broad labels
  such as speech, music or typing) and the sounds it recognized in the last minute. Anything
  older is in `recent.md`; if neither has it, say Varys can't tell.
- The camera's own checks know people, light, the user's face and the COCO things above, not
  where they are or what they do. For anything else, such as a particular object, gestures
  or what the user holds up, use `look`.
- It knows one person, the user, and nobody else by name. It doesn't see the computer's screen.

## Routines

Routines tell Varys what to do when something happens. Each routine is one Markdown file in
`~/Varys General/routines/` (or `$VARYS_GENERAL/routines/`). Varys fires routines itself, exactly when
the event happens, and runs an agent with the file's instructions.

```markdown
---
on: person_entered
attach_frame: true
cooldown: 30m
tools:
  - mcp: github
---
Welcome me back by name if you can see it's me. Then tell me how many pull requests are
waiting for my review, in one sentence.
```

The full format is in [references/routine-format.md](references/routine-format.md), and
there are complete examples in [references/examples/](references/examples/).

A `greeting` line is spoken the moment the routine fires, before the agent starts. To speak
again while the work is still going, add `- mcp: varys/say` and call the varys `say` tool;
the final reply is spoken afterwards. Optional `model` (for example `haiku`) is passed to
the agent CLI for that routine.

### Once, or every time

"Tell me when the doorbell rings" or "let me know when I'm back at my desk" is about once: call
`when`. "Every time", "whenever", "always", "each morning" or "from now on" is a routine. If
you can't tell, do it once and offer, in the same sentence, to make it happen every time.

### Adding or changing a routine

1. List the folder and read the routine first if it exists. Change only what the user asked
   for; keep their wording in the instructions where you can.
2. Pick a short kebab-case file name (`walk-in.md`, `email-check.md`).
3. Give the routine only the tools it needs. Never add tools, especially `shell`, `edit` or
   `browser`, unless the user's request needs them, and say which ones you added.
4. Write the instructions as you would brief a colleague: what to check, what to say, and
   when to stay quiet. Remind the routine that its reply is spoken.
5. Run `varys check` and fix every problem it reports. Varys ignores invalid routines.
6. Tell the user in one or two spoken sentences what will happen and when, as they will
   notice it ("From now on, when someone comes in, I'll say welcome back and tell you your
   next meeting."), and that they can ask you to change or pause it. Say so if it fires for
   anyone, not just them: Varys can't tell who walked in before the routine looks.

### Seeing, pausing and removing routines

- **"What routines do I have?"** Read the files in the routines folder and say each one in a
  short spoken sentence: when it runs and what it does, in the user's words, not file names,
  YAML or tool names. Mention paused ones last, as paused. `varys check` lists any that are
  broken and why.
- **"Why did you say that?" or "why didn't you greet me?"** `memory/recent.md` and the recent
  events in your prompt say which routine ran, why, and whether it had nothing to say or
  failed. Answer from that in a sentence, and offer to change or pause it.
- **Pause** ("stop the morning briefing for now"): set `enabled: false`. **Resume**: take the
  line out. Varys picks either up within seconds; no restart.
- **Remove**: deleting the file can't be undone, so ask once ("Delete the morning briefing, or
  just pause it?") unless they clearly said delete.
- **Ideas** ("what can you automate?", or the user has no routines but `walk-in.md`): offer two
  or three in a sentence each, picked from [references/examples/](references/examples/) and
  what they have connected (a calendar, mail, a coding agent), and build the one they choose.

Besides Varys's own events, `on:` can name any event of lowercase letters, digits, `_` or `-`.
Varys emits `lights_on` itself when a camera's picture jumps from dark to bright, and a
sound's name when a microphone hears it: `doorbell`, `knock`, `smoke_alarm`, `alarm_clock`,
`phone_ringing`, `baby_crying`, `dog_barking`, `cat_meowing`, `glass_breaking` or `siren`
(see [references/examples/doorbell.md](references/examples/doorbell.md)), and any other sound
the model knows when a routine names it, such as `microwave_oven`. Anything else
comes from `varys emit` or the `emit` tool. Routines Varys starts can't emit events.

For example, "also tell me the weather when I come in" means adding `- web` to the tools of
the existing `person_entered` routine and a sentence about the weather to its instructions,
not creating a second routine.

To turn a routine off without deleting it, set `enabled: false`.

## Setting up Varys

When the user asks for help setting Varys up ("help me set up Varys", "add my phone", "use the
kitchen speaker"), work through what they ask for, one step at a time, and run `varys doctor`
at the end. It changes nothing, and each `!` line it prints comes with the fix.

1. **First install.** In the Varys folder: `npm install`, `npm run build`, then
   `npx varys setup` (`--local` for voices that run on the computer, without an OpenAI key).
   Setup is safe to run again: it keeps the config, routines and profile, installs the hooks
   and takes out the `claude` alias older versions added. Tell the user to restart open Claude
   Code sessions (quit and reopen the desktop app) so they load the hooks.
2. **Devices.** A phone is added from the console (Add a phone, then scan the QR code on the
   same Wi-Fi). `varys use` lists which microphone, camera and speaker Varys uses;
   `varys use <mic|camera|speaker> <device> [--place <place>]` picks one by its name, and `auto` lets
   Varys pick one that is on. On macOS, the user should choose Allow when asked whether node may
   accept incoming network connections, or phones get no audio. A device without a browser (a
   Raspberry Pi, a small board with a microphone) pairs with a code from `varys pair`;
   docs/devices.md in the Varys folder says how it connects, and has an example. A camera on
   the network, or a USB camera on a computer without a screen, is an entry under `"cameras"`
   in `~/.varys/config.json`: `[{ "name": "Front door", "url": "rtsp://user:password@192.168.1.20:554/stream2" }]`.
   Read the file first and keep everything else in it; ask the user for the camera's address
   rather than guessing it. `rtsp://` and `/dev/video0` need ffmpeg; restart Varys after.
3. **Places.** Everything is one place, `home`, by default; don't add places unless the user
   wants a separate area with its own devices and routines. A place is an entry under
   `"places"` in `~/.varys/config.json`, for example
   `"places": { "desk": { "devices": ["This computer"] }, "garage": { "devices": ["Garage phone"] } }`.
   Read the file first and keep everything else in it. `devices` names devices as the console
   shows them; `"all"` means every device. A place can also pick `microphone`, `camera` and
   `speaker`, and limit `folders` to project folders sessions started from there may reach.
   Restart Varys after changing places, and give routines that belong to one place a
   `place:` line.
4. **Routines.** See below. Varys starts with `walk-in.md` and `talk.md`.
5. **Voice and face.** Once Varys runs, have it learn the user's voice and face: call `learn`
   with `voice`, then with `face` (Varys tells the user what to do), or have the user run
   `varys learn` in a terminal. Setup in a terminal ends with this step.
6. **Check.** `varys doctor` while Varys runs also checks each place's devices, today's audio
   and that open sessions can take the user's words.

Don't put the user's keys in files other than `~/.varys/config.json`, and don't print them.

## Memory

Varys runs general requests in `~/Varys General/`. `memory/profile.md` is Varys's one short profile of
the user (under 2000 characters), which every Varys run reads; replace outdated lines instead of
adding. `memory/recent.md` is written by Varys (what happened recently and what it said); read
it but don't edit it.

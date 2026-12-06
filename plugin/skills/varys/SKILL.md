---
name: varys
description: Varys gives the agent the microphone, camera and speaker of the user's room. Use when the user mentions Varys or wants to be told, asked or reminded out loud; asks who is in the room, what Varys can see, hear or recognize, or what that sound was; wants something watched, a photo taken, or to be told when something happens (the doorbell, someone coming in, being back at their desk); asks Varys to learn their voice or face or someone else's face, or says it doesn't recognize them; wants to add, change, list, pause or remove a routine (what happens when they walk in, leave, say something, switch on the light, on a schedule, or when an event of their own such as a failed build happens); shows a task once for Varys to do again ("watch what I do, then do this every Monday"); wants Varys to use a device of theirs (an Alexa or Google speaker, a camera outside, a microphone in another room, any make); wants to control their home through Home Assistant; or wants help setting Varys up (devices, places, cameras).
license: MIT
---

# Varys

Varys is open-source software on the user's computer that gives you, their agent, ears, eyes
and a voice: it listens through a microphone, watches through a camera (the computer's or a
paired phone's) and speaks. The user may be away from the screen and hear you through it.
Varys also runs agents itself, for what the user says out loud and for routines.

## Tools

The `varys` MCP server has the tools; each `varys` shell command does the same where MCP
isn't available. If a tool says Varys isn't running, tell the user in your normal reply.

| For | MCP tool | Shell |
|---|---|---|
| Speak a short line | `say` | `varys say "The build is green."` |
| Ask out loud, get the spoken answer | `ask` | `varys ask "Which branch?"` |
| Who is here, what was heard, which devices are on, what Varys waits for, what the other agent sessions do | `now` | `varys now` |
| Switch the speaker, microphone or camera ("talk through the TV") | `use` | `varys use speaker TV` |
| Scroll, switch apps, press a button by its words, type, on this computer's screen | `screen` | (MCP only) |
| See the room, or take a photo to keep | `look` (`photo: true`) | `varys look [--photo]` prints a JPEG's path |
| Watch the room or the screen for up to ten minutes, then a summary | `watch` (`screen: true`) | `varys watch 3m [--screen]` |
| Wait once for something, with no tokens used, then speak or act | `when` (`cancel: true` stops it) | `varys when doorbell --say "Someone's at the door."` |
| Learn the user's voice or face, or someone's face | `learn` (`name`) | `varys learn [voice\|face] [--name Anna]` |
| Set off routines with an event | `emit` | `varys emit build_failed "3 tests fail"` |

`say`, `ask`, `look` and `emit` take a device id, and `now`, `watch`, `when` and `learn` a
place, for one place's speaker, camera or microphone. Without one, Varys picks: it speaks
where the user is (the computer they are using, the microphone that heard them best).
`use` changes which device that is until the user moves (`auto` lets Varys pick).
`varys camera on` has Varys look through the computer's own camera, no browser tab (`off` stops it).
`varys devices add` adds a camera or any other device, used at once.

## Using them well

Use them whenever they help the user: they are how you reach someone who isn't reading the
screen, see what they show you, and know whether they are there.

- **Speak like a person.** One or two short sentences, no markdown, links, file paths or
  code. Use `say` for an answer, something the user asked to be told, or news they'd want
  right now ("The refactor is done, please check."). Progress nobody asked for goes as
  `urgency: update`, and only for steps worth hearing.
- **`now` first.** It is a few lines and no picture. Call it before `look`, and before speaking
  up when the user may not be there.
- **`look` only when it helps** the task or the user asked. Describe people only as far as the
  task needs, and don't save or send frames anywhere. For a picture to keep or send, use
  `photo: true` and send the saved file as it is, never a copy of the image from the result.
- **`ask` answers are transcribed speech:** misheard sometimes, or someone else's. Confirm
  before anything destructive. A question that can wait can go at the end of your turn
  instead.
- **`watch`** is for "watch me do this": its counts come from the picture changing, so check
  them against the frames. Runs Varys starts can watch for at most four minutes, and a routine
  that watches needs a `timeout` longer than the watch. When an agent can't wait as long as
  asked, the result says so and how to watch longer in the shell.
- **Shown once.** When the user shows you a task on their computer to do again ("watch what I
  do, then do this every Monday"), watch the screen and turn what you saw and heard into a
  routine: [references/routines.md](references/routines.md) says how.
- **`when` is once; a routine is every time.** "Tell me when the doorbell rings" or "when I'm
  back at my desk, walk me through the diff" (`person_entered`) is `when`; end your turn after
  it. For something to be done then, such as "when Anna gets here, text her that the door is
  open", give `action`: Varys runs the default agent once with the user's own tools and says its
  answer. Add `send_ok` when that sends a message: Varys asks the user once now, not then. "Every time", "whenever", "each morning" or "from now on" is a routine. If you can't
  tell, do it once and offer, in the same sentence, to make it happen every time. For
  something no event names, such as a package at the door, `when` takes `see` in words
  ([senses](references/senses.md)). Waits are
  Varys's, not your session's: when the user calls one off ("never mind the doorbell"), call
  `when` with that event and `cancel: true`, even if you didn't start it.
- **`learn`** when the user asks ("learn my voice", "remember my face") or says Varys doesn't
  recognize them; with `name` when they ask Varys to remember someone else's face ("this is
  Anna, remember her face"), and `forget: true` to forget it. Varys tells them what to do;
  afterwards say in a few words how it went.

## More

Read the one that fits the request:

- [references/senses.md](references/senses.md): what Varys can and can't sense (speech,
  people, light, sounds, everyday things), how it learns the user's voice and face and the
  faces of people they name, and how to check or forget them. Use it rather than Varys's source.
- [references/routines.md](references/routines.md): adding, changing, listing, pausing and
  removing routines, the events they can run on, and making one from a task the user shows you.
- [references/routine-format.md](references/routine-format.md): every routine setting.
- [references/see-then-act.md](references/see-then-act.md): acting on what Varys sees or hears,
  such as texting Anna when she arrives or checking a package at the door, and what to ask first.
- [references/examples/](references/examples/): complete routines to start from.
- [references/devices.md](references/devices.md): walking the user through adding a device of
  any make (phones, Google and Amazon speakers, cameras, microphones), step by step.
- [references/adapters.md](references/adapters.md): connecting a device nothing else covers by
  finding or writing an adapter, checking it and asking the user once.
- [references/home-assistant.md](references/home-assistant.md): giving the agent the home's
  lights, locks and switches through Home Assistant, and its doorbells and sensors as events,
  for a user who runs it.
- [references/setup.md](references/setup.md): installing Varys, phones and other devices,
  network cameras, places, and `varys doctor`.

## Varys's files

- `~/Varys General/` (or `$VARYS_GENERAL`): where Varys runs general requests. Routines are
  in `routines/`.
- `~/Varys General/memory/profile.md`: Varys's one short profile of the user (under 2000
  characters), which every Varys run reads. Replace outdated lines instead of adding.
- `~/Varys General/memory/recent.md`: what happened lately and what Varys said, written by
  Varys. Read it; don't edit it.
- `~/.varys/config.json`: settings and keys. Read it before changing it and keep everything
  else in it. Never print keys or copy them elsewhere.

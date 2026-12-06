# Routines

Contents: what a routine is, adding or changing one, learning one by being shown a task, the
events routines run on, and seeing, pausing and removing them.

A routine tells Varys what to do when something happens. Each one is a Markdown file in
`~/Varys General/routines/` (or `$VARYS_GENERAL/routines/`). Varys fires it the moment the event
happens and runs an agent with the file's instructions; the agent's reply is spoken.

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

Every setting is in [routine-format.md](routine-format.md), and there are complete routines in
[examples/](examples/). Setup offers a few starters and writes only the ones the user picks:
`agent-done.md` (an agent finished or needs them; ticked unless they untick it), `walk-in.md`
(greets them when they sit down), `email.md` (new email that matters, every 30 minutes),
`morning-brief.md`, and `leave.md` (notes where they left off, for the brief).

## Adding or changing a routine

1. List the folder and read the routines first. If one already runs on the same event, change
   it rather than adding a second: "also tell me the weather when I come in" means adding
   `- web` to the tools of the `person_entered` routine and a sentence about the weather to its
   instructions. Change only what the user asked for, and keep their wording where you can.
2. Pick a short kebab-case file name (`walk-in.md`, `email-check.md`).
3. Give the routine only the tools it needs. Never add tools, especially `shell`, `edit` or
   `browser`, unless the request needs them, and say which ones you added. A routine that
   works with the user's apps and devices, such as playing music, takes `user`: their own
   settings decide, and the permission check asks out loud before anything risky. A `shell`
   grant pins it to one command, for a job that is always the same.
4. Write the instructions as you would brief a colleague: the goal, what to say, and when to
   stay quiet, not the steps. Say "play it on a speaker that can play music", not a device's
   name or a script: each run is told the devices on now (which speaker Varys talks through,
   which one plays something) and the ways that worked before (the profile's "Ways that
   worked"), and works the steps out then. So the routine keeps working when a device is
   renamed, moved or off, or Varys talks through another speaker. Remind the routine that its
   reply is spoken; `say` and the reply speak on the place's speaker, whichever device that
   is. [examples/walk-in-music.md](examples/walk-in-music.md) is one written this way.
5. Run `varys check` and fix every problem it reports: Varys skips invalid routines.
6. Tell the user in one or two spoken sentences what will happen and when, as they will
   notice it ("From now on, when someone comes in, I'll say welcome back and tell you your
   next meeting."), and that they can ask you to change or pause it. Say so if it fires for
   anyone, not just them: Varys can't tell who walked in before the routine looks.

A `greeting` line is spoken the moment the routine fires, before the agent starts. To speak
again while the work is still going, add `- mcp: varys/say` to the tools and call `say`; the
final reply is spoken afterwards. `model` (for example `haiku`) picks the agent's model.

## Learning a routine by being shown

"Watch what I do" or "let me show you how I file these": the user does a task once on their
computer, and you turn it into a routine.

1. Say in one short sentence, with `say`, that you're watching and that they can talk you
   through it and say "done" when they finish: the watch holds your turn, so a reply would come
   too late. Then call `watch` with `screen: true`, `seconds: 600` and `frames: 8`.
2. It comes back when they say "done" or the time is up, with which app was in front when, what
   they said and when (`- Said: 0:12 "these are the agency's invoices"`), and the pictures that
   differ most. What they said tells you why. If time ran out before they said done (runs
   Varys starts can wait about four minutes), watch again and put the two together.
3. Take when it runs from their words. "Every Monday" is `on: schedule` with `at` and `days`;
   with no time said, pick a sensible one and say it when you read the routine back. For
   "whenever an invoice comes in", Varys has no event for new mail: use `every: 30m`, look for
   new ones, and stay quiet with `ok: false` when there are none
   ([examples/email-check.md](examples/email-check.md) checks mail on a schedule too). An event
   Varys senses (a sound, someone walking in, a custom event from `varys emit`) is used as it
   is. If they didn't say, ask: every time something happens, or on a schedule?
4. Write the instructions as a brief, not a replay: the goal; the steps in plain words, naming
   what you saw (which folder, which sender, which sheet, what went where), never places on
   the screen or the order of clicks; what changes each run (this week's invoices, the date),
   said as such; how to tell it worked, and what is already done (a row already there, a file
   already saved), so a run never does one twice; and when to stay quiet. Keep a step that
   sends, pays or deletes only if they showed it or asked for it: Varys asks them out loud
   before it happens. It must work without the pictures: never save or quote them, and never
   copy passwords, card or account numbers or other private details from the screen into it.
5. Give it what the task needs, usually `user`, so their own connectors and apps are used. Tell
   it to use a connector or a command where one does the job, and to work on the screen only
   when nothing else can; one that runs often shouldn't take the screen from the user. Give it a
   `timeout` that fits the work: the default, 2 minutes, is short for a task with several
   steps. [examples/weekly-invoices.md](examples/weekly-invoices.md) is written this way.
6. Ask at most one short question in all, before you write it: when it should run, if they
   didn't say, or else what isn't clear from what you saw (which account? always the same
   sender? send the reply too?).
7. Run `varys check`, say in one or two spoken sentences what will happen and when, as they
   will notice it, and offer to try it once now while they watch. If they say yes, do the steps
   now and fix the routine from what went wrong.

## Events

`on:` takes `person_entered`, `person_left`, `user_said` (with `phrases`),
`agent_notification`, `schedule` (with `every` or `at`), or any event name of lowercase
letters, digits, `_` or `-`. Varys sends these itself:

- `lights_on` when a camera's picture jumps from dark to bright.
- A sound's name when a microphone hears it: `doorbell`, `knock`, `smoke_alarm`,
  `alarm_clock`, `phone_ringing`, `baby_crying`, `dog_barking`, `cat_meowing`,
  `glass_breaking` or `siren` (see [examples/doorbell.md](examples/doorbell.md)), and any other
  sound the model knows when a routine names it, such as `microwave_oven`.
- `<sound>_stopped` when a sound that went on hasn't been heard for about 30 seconds, such as
  `music_stopped` or `vacuum_cleaner_stopped`.
- `<thing>_appeared` and `<thing>_gone` for everyday things the camera knows, such as
  `cat_appeared` or `car_gone`.
- `<name>_arrived` when a camera recognizes someone whose face the user had Varys learn, such
  as `anna_arrived`, for "every time Anna comes over, text her the door's open" (see
  [examples/visitor.md](examples/visitor.md) and [see-then-act.md](see-then-act.md)).

Anything else comes from `varys emit` or the `emit` tool. For "tell me every time the build
fails", write a routine with `on: build_failed` and emit `build_failed` when it happens; a
project's own scripts can run `varys emit build_failed "3 tests fail"` too. Runs Varys starts
can't emit events, so a routine can't set itself off.

## Seeing, pausing and removing routines

- **"What routines do I have?"** Read the files and say each one in a short spoken sentence:
  when it runs and what it does, in the user's words, not file names, YAML or tool names.
  Mention paused ones last, as paused. `varys check` lists any that are broken and why.
- **"Why did you say that?" or "why didn't you greet me?"** `memory/recent.md` and the recent
  events in your prompt say which routine ran, why, and whether it had nothing to say or
  failed. Answer from that in a sentence, and offer to change or pause it.
- **Pause** ("stop the morning briefing for now"): set `enabled: false`. **Resume**: take the
  line out. Varys picks either up within seconds, with no restart.
- **Remove**: deleting the file can't be undone, so ask once ("Delete the morning briefing, or
  just pause it?") unless they clearly said delete.
- **Ideas** ("what can you automate?", or the user has only starter routines): offer two
  or three in a sentence each, picked from [examples/](examples/) and what they have connected
  (a calendar, mail, a coding agent), and build the one they choose.

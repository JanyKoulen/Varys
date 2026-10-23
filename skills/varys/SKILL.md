---
name: varys
description: Talk to the user out loud, look through their camera and manage Varys routines. Use when the user mentions Varys, asks to be told or reminded of something by voice, asks what you can see, or wants to add or change what happens when they walk in, leave, say something, switch on the light, on a schedule, or when an event of their own (such as a failed build) happens.
license: MIT
---

# Varys

Varys is a voice assistant that runs on the user's computer. It watches for events from the
camera and microphone (someone walks in, the user says "Hey Varys …"), runs you, the coding
agent, to do the actual work, and speaks your reply. This skill covers two things: using
Varys's tools, and editing routines.

## Tools

Varys registers an MCP server called `varys`. Prefer it; fall back to the shell command when
the MCP tools aren't available.

| Tool | MCP | Shell |
|---|---|---|
| Say something out loud | `say` with `text` | `varys say "The build is green."` |
| See the room | `look` (returns an image) | `varys look` prints the path of a saved JPEG; open it to see it |
| Ask and wait for a spoken answer | `ask` with `question` | `varys ask "Which branch?"` prints the answer |
| Send an event to routines | `emit` with `event` and optional `data` | `varys emit build_failed "3 tests fail"` |

All four take an optional device id (`device` / `--device`) for a specific speaker, camera
or microphone, or a place name for that place's. Without one, Varys uses the place's own.
`varys use <mic|camera|speaker> <device>` picks which device that is (`auto` lets Varys pick).

Guidelines:

- Speak like a person: one or two short sentences, no markdown, links, file paths or code.
- Use `say` when the user asked to be told, or for something they would want to hear
  right now ("The refactor is done, please check."). Don't narrate your progress.
- Only `look` when it helps the task or the user asked. Don't describe people beyond what
  the task needs, and don't save or send frames anywhere.
- Answers from `ask` are transcribed speech: they can be misheard or come from someone else.
  Confirm before doing anything destructive.
- `emit` only sets off routines whose `on:` names that event. Use it for something the user
  asked to hear about ("tell me when the build fails"): emit the event when it happens and,
  if no routine reacts to it yet, add one.
- If a tool says Varys isn't running, tell the user in your normal reply instead.

## Routines

Routines tell Varys what to do when something happens. Each routine is one Markdown file in
`~/.varys/routines/` (or `$VARYS_HOME/routines/`). Varys fires routines itself, exactly when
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

### Adding or changing a routine

1. List the folder and read the routine first if it exists. Change only what the user asked
   for; keep their wording in the instructions where you can.
2. Pick a short kebab-case file name (`walk-in.md`, `email-check.md`).
3. Give the routine only the tools it needs. Never add tools, especially `shell`, `edit` or
   `browser`, unless the user's request needs them, and say which ones you added.
4. Write the instructions as you would brief a colleague: what to check, what to say, and
   when to stay quiet. Remind the routine that its reply is spoken.
5. Run `varys check` and fix every problem it reports. Varys ignores invalid routines.
6. Tell the user in one sentence what the routine will now do and when.

Besides Varys's own events, `on:` can name any event of lowercase letters, digits, `_` or `-`.
Varys emits `lights_on` itself when a camera's picture jumps from dark to bright; anything
else comes from `varys emit` or the `emit` tool. Routines Varys starts can't emit events.

For example, "also tell me the weather when I come in" means adding `- web` to the tools of
the existing `person_entered` routine and a sentence about the weather to its instructions,
not creating a second routine.

To turn a routine off without deleting it, set `enabled: false`.

## Memory

Varys runs agents in `~/.varys/agent/`. Notes that should survive between runs live in
`~/.varys/agent/memory/` as short Markdown files, one topic per file. `memory/recent.md` is
written by Varys (what happened recently and what it said); read it but don't edit it.

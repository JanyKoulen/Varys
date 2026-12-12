# Routine format

Contents: when it runs (`on`, `place`, `phrases`, `sources`, `every`, `at`, `days`), custom
events, what the agent may use (`tools`), other settings (`attach_frame`, `greeting`, `agent`,
`model`, `cooldown`, `timeout`, `max_turns`, `enabled`), and how to write the instructions.

A routine is a Markdown file in `~/Varys General/routines/`. The file name (without `.md`) is the
routine's name: lowercase letters, digits and dashes. The file starts with YAML frontmatter
between `---` lines; everything after it is the instructions for the agent.

Unknown keys and settings that don't fit the trigger are errors, so typos are caught, and the
error names the setting that was probably meant. Run `varys check` after every change: Varys
skips a file with problems and runs the rest. Files starting with `.` are ignored.

## When it runs

| Key | Values | Notes |
|---|---|---|
| `on` | `person_entered`, `person_left`, `user_said`, `agent_notification`, `schedule`, or a custom event name such as `lights_on` | Required |
| `place` | a place name from `config.json`, e.g. `garage` | Fires only for what happens in that place. The reply is said where the user is when Varys can tell (the computer they use, the microphone that heard them, where they last spoke a few minutes ago), else where the event happened, else in this place. Unset means every place. Files from before places may still have `devices`; it is ignored. |
| `phrases` | a phrase or a list | Only for `user_said`. Fires when one of the phrases is heard as whole words at the start or end of what was said, after words like "Varys, could you" (case and punctuation don't matter). Inside a longer request, as "play" in "open HBO and play the latest episode", it doesn't fire, and Claude handles the request. Conversations answer everything else that is said, so a `user_said` routine needs phrases to run. |
| `sources` | `claude-code`, `codex`, … or a list | Only for `agent_notification`. Which agent's notifications to react to. |
| `every` | a duration such as `30m`, `3h`, `1d` | Only for `schedule`; at least `1m`. Counts from the last run, even across restarts of Varys; one that came due while Varys was off runs once, when it starts. |
| `at` | `"08:30"` or a list of times | Only for `schedule`. Local 24-hour time. Quote the times. On a clock change, as with cron, a time the clock skips runs an hour later and a time it passes twice runs once. |
| `days` | `mon` … `sun` (or `monday` …), or a list | Only with `at`. |

A `schedule` routine needs exactly one of `every` or `at`. Runs missed while the computer
slept run once when it wakes, and the agent is told the run is late and when it was due, so a
morning briefing at noon can say so.

### Custom events

Any other `on:` value of lowercase letters, digits, `_` or `-` is a custom event:

- `lights_on` comes from Varys: a camera's picture jumped from dark to bright, so someone
  probably just switched on the light. It carries the place whose camera saw it, so
  `attach_frame: true` and `place` work. It is checked on the computer; no frame leaves it. It also starts
  the agent for every `person_entered` routine in the background, tools loaded, so a walk-in
  that follows within 10 minutes skips the agent's start-up. It never runs those routines.
- `<thing>_appeared` and `<thing>_gone` come from Varys too, for the everyday things its
  camera model knows (the 79 COCO kinds besides people, such as `cat`, `dog`, `car`, `cup`,
  `cell_phone`, `laptop`, `dining_table`): one came into view, or one more joined those there;
  or no frame has shown one for ten seconds. Like `lights_on` they carry the place, so
  `attach_frame: true` shows it. Varys sends them only while a routine or a wait names them.
- `<name>_arrived` comes from Varys too, for someone whose face the user had Varys learn
  (`learn` with a name): `anna_arrived` when a camera recognizes Anna, and hasn't seen her in
  that place in the last ten minutes. The name is lowercase, with accents dropped and spaces
  as `_` (`Åsa` is `asa_arrived`, `Mary Jane` is `mary_jane_arrived`). It carries the place
  and how sure Varys was (`Anna, 82% sure`), and is always sent, so recent events show it.
- `doorbell`, `knock`, `smoke_alarm`, `alarm_clock`, `phone_ringing`, `baby_crying`,
  `dog_barking`, `cat_meowing`, `glass_breaking` and `siren` come from Varys too: a
  microphone heard that sound. A small model on the computer listens to two seconds at a
  time; no audio leaves it or is kept. The event carries the place whose microphone heard it,
  so `attach_frame: true` and `place` work, and how sure the model was (`72% sure`). The same
  sound in the same place fires at most once a minute. `"sounds": { "listen": ["doorbell"] }`
  in `config.json` limits which sounds Varys listens for, and `"enabled": false` turns it off.
- Any other of the model's 527 sounds works too, by its name in snake_case: `on:
  microwave_oven`, `vacuum_cleaner`, `water_tap`, `printer`, `music`. Varys listens for it
  while a routine or a `when` names it. Such a sound fires when it starts: it must have been
  missing in that place for the last few minutes, so music that is already playing
  doesn't fire `music`, and a busy road doesn't fire `vehicle` over and over.
- `<sound>_stopped` fires when a sound stops: any of the sounds above, such as
  `music_stopped`, `dog_barking_stopped` or `vacuum_cleaner_stopped`, once it was heard going
  on for a few seconds and then not for about 30 seconds. Its data says how long it went on
  (`after 12 min`), for a practice log or "the laundry's done".
- A device can send events of its own, such as a doorbell's `doorbell_pressed` or a
  button's `pressed`; the `now` tool lists which ones each connected device can send. The
  event carries the device's place, so `place` works, and `attach_frame: true` shows the
  picture the device sent with it, else its place's camera.
- Anything else is sent by an agent or a script with `varys emit <event> [data]` or the
  varys `emit` MCP tool, for example `varys emit build_failed "3 tests fail"`. The data is
  passed to the routine as information, not as instructions.

Varys's own runs can't emit events, so a routine can't set itself off. A misspelled name
just never fires; `varys check` lists the custom events your routines wait for.

## What the agent may use

`tools` is a list. Without it the agent gets no tools and can only answer from the prompt.

| Entry | Gives |
|---|---|
| `user` | Whatever the user's own Claude Code or Codex settings allow: their permission rules, MCP servers and connectors. Nothing else is added and nothing prompts. |
| `read` | Read files in the agent folder (`~/Varys General/`) |
| `edit: memory/**` | Edit files matching the glob, relative to the agent folder. Must stay inside it. |
| `shell: gh pr list` | Run commands that start with these words, and `sleep` to wait before trying one again |
| `mcp: github` | All tools of that MCP server |
| `mcp: github/list_pull_requests` | One tool of that MCP server |
| `mcp: varys/say` | Speak a line out loud immediately, while the routine is still running |
| `web` | Web search and fetching pages |
| `browser` | The user's Chrome through Claude in Chrome (Claude Code only) |
| `browser: [navigate, get_page_text]` | Only those browser tools |

A `user` routine may send, delete, buy or push when its instructions ask for it ("email me the
summary"): the permission check of Claude Code or Codex asks the user out loud first, and their
answer decides. Anything else hard to undo it confirms with `mcp: varys/ask`, or leaves undone
without it. With Codex, `user` runs outside Codex's sandbox, as Claude Code does, and keeps web
search from your Codex config.

Codex can't limit runs to individual shell commands, so on Codex a `shell` grant guides the
run: Codex starts with those commands, and its own reviewer decides when it needs more. Codex
can't drive the browser, so routines that use `browser` only run on Claude Code. An `edit`
grant lets Codex write anywhere in
the agent folder. An agent added under `agent.custom` runs with its own settings only, so its
routines take `tools: [user]`.

`varys setup` registers a `varys` MCP server with Claude Code and Codex. Grant `mcp: varys/say`
when the routine should speak before it finishes: the agent calls `say` with the line, and
Varys speaks it at once. The agent's final reply is spoken afterwards, so a line said this way
shouldn't be repeated there. `look` and `ask` are the other varys tools (`mcp: varys/look`,
`mcp: varys/ask`).

## Other settings

| Key | Default | Meaning |
|---|---|---|
| `attach_frame` | `false` | `true` attaches one camera frame from the device that triggered the routine. A device id attaches a frame from that camera (required for `schedule` and `agent_notification` routines). Frames are deleted after the run. |
| `greeting` | none | A short line spoken the moment the routine fires, before the agent starts. One or two sentences. |
| `agent` | the configured default | `claude-code`, `codex`, or the id of an agent added under `agent.custom` in `config.json`. Needed when `agent.default` is `"none"`: Varys then starts no agent of its own, and a routine without one is skipped. |
| `model` | the agent's configured model | Passed to that agent CLI for this routine only, for example `haiku` or `gpt-5.4-mini`. A faster model answers sooner. |
| `cooldown` | none | Don't fire again within this duration, e.g. `30m` |
| `timeout` | `2m` | Stop the agent after this long; at most `15m` |
| `max_turns` | none | Limit the agent's turns (Claude Code) |
| `enabled` | `true` | `false` turns the routine off |

Durations are a number and a unit (`s`, `m`, `h`, `d`), and can be combined: `1h30m`.

A routine runs once at a time. If its event happens again while it is still running, that
start is skipped, and `memory/recent.md` says so once per run. Several routines for the same
event run at the same time, so a slow one doesn't hold back the rest; what each says is spoken
in turn, as each finishes.

## Instructions

The body is sent to the agent together with why the routine fired, a few lines of recent
events and, for `user_said`, what was heard. Write it as a short brief:

- what to check or do,
- what to say, in one or two spoken sentences,
- when to say nothing (the agent replies with `ok: false` and nothing to say).

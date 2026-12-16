# The Varys guide

How to install Varys, set it up and use it every day. The [README](../README.md) says what Varys is, [SECURITY.md](../SECURITY.md) what it keeps and what leaves your computer.

If you're an agent setting Varys up for someone, go to [Installing for someone else](#installing-for-someone-else).

- [Install](#install)
- [Set up](#set-up)
- [Run it](#run-it)
- [Talk to it](#talk-to-it)
- [Your agent sessions](#your-agent-sessions)
- [What it notices](#what-it-notices)
- [Devices and places](#devices-and-places)
- [Voices and languages](#voices-and-languages)
- [Routines](#routines)
- [Settings](#settings)
- [Commands](#commands)
- [When something's wrong](#when-somethings-wrong)
- [Accounts and costs](#accounts-and-costs)

## Install

You need:

- macOS, Linux or Windows 10 or 11.
- Claude Code 2.1.224 or later, or Codex, installed and signed in. Varys runs it on the plan you already have.
- For the voice, one of: an OpenAI API key (the smoothest), an ElevenLabs key, or nothing, for voices that run on your computer.

macOS and Linux:

```sh
curl -fsSL https://janykoulen.github.io/Varys/install.sh | sh
```

Windows, in PowerShell:

```powershell
irm https://janykoulen.github.io/Varys/install.ps1 | iex
```

From a clone of this repository, run `./install.sh` in it, or on Windows double-click `install.cmd`. It builds that copy and installs it the same way.

The installer needs no admin password. It puts Varys in `~/.varys/app` and the `varys` command in `~/.local/bin`, and adds that folder to your `PATH`. It uses the Node.js you have when it's version 22 or newer; otherwise it downloads Node for Varys alone and checks it against the checksums nodejs.org publishes. Then, if you're at a terminal, it starts setup.

| Option (`install.sh`) | PowerShell | What it does |
|---|---|---|
| `--no-setup` | `-NoSetup` | Install only, without starting setup |
| `--no-modify-path` | `-NoModifyPath` | Leave your shell's startup file and `PATH` alone |
| `--from <file or folder>` | `-From <file or folder>` | Install a clone or a `.tgz` from `npm pack` instead |

To pass an option through the pipe: `curl -fsSL https://janykoulen.github.io/Varys/install.sh | sh -s -- --no-setup`.

**Update** with `varys update`. It updates Varys the way it was installed and keeps your settings. Running the installer again does the same.

**Uninstall** with `varys uninstall`. It takes Varys out of your agents and off the computer. Your settings in `~/.varys` stay unless you add `--all`, which also deletes the models and stops the computer trusting Varys's certificate. Your routines and profile in `~/Varys General` always stay, and a phone that trusts the certificate keeps it until you remove it in the phone's settings.

### Installing for someone else

For an agent asked to "install Varys and set it up with me". Most of it you can do; a few steps need the person.

1. **Install.** Run the one-liner above for their system. Without a terminal it installs and stops before setup.
2. **Ask about the voice.** If they have an OpenAI key, setup uses OpenAI's voice. Put the key in `~/.varys/config.json` under `"openai": { "apiKey": "…" }`, or have them set `OPENAI_API_KEY`. Never print it. Without a key, use local voices.
3. **Set up.** Run `varys setup`, or `varys setup --local` for local voices. Run without a terminal, it asks nothing: it downloads the models, connects every agent it finds and ends with `varys doctor`. Fix each `!` line it prints; each comes with the fix.
4. **Start.** Varys runs until it's stopped. Ask the person to run `varys` in a terminal of their own, so it keeps running after your session ends.
5. **Their part.** On a Mac they click Allow when macOS asks about the microphone. If they want their agents to work their apps, they also switch on Accessibility, Automation, Screen Recording or Full Disk Access; `varys permissions`, run in their own terminal, walks through each. Then `varys learn` teaches Varys their voice and face: they read a few sentences out loud and look at the camera. It needs Varys running.
6. **Restart their Claude Code sessions** (quit and reopen the desktop app) so they load the Varys plugin.
7. **Try it.** Have them say "Hey Varys, what time is it?" Run `varys doctor` again while Varys runs: it also checks the devices and that each open session can take their words.

## Set up

`varys setup` in a terminal walks you through it. Esc skips a step.

1. What it found on this computer: your agents and any keys.
2. Which agents get Varys, and which one Varys runs for you (Claude Code or Codex).
3. The voice: OpenAI's, ElevenLabs', or the local ones.
4. Speakers and TVs on your Wi-Fi, if it finds any.
5. What Varys should call you.
6. On a Mac, the permissions it needs.
7. It starts Varys, checks the sound and turns on the camera.
8. It learns your voice from a few sentences and your face from a few seconds at the camera.
9. Starter routines to pick, and a few questions so it knows you.

Run it again any time. It offers to keep your settings and check them, review each choice, or start over. `varys setup <part>` changes one part: `agents`, `voice`, `name`, `permissions`, `routines` or `sound`.

With options, or without a terminal, setup asks nothing:

| Option | What it does |
|---|---|
| `--local` | Voices that run on this computer, with no key |
| `--agent <id>` | The agent Varys runs: `claude-code`, `codex`, or `none` to run none of its own |
| `--skip-models` | Don't download the local models now |

What setup changes:

| Where | What |
|---|---|
| `~/.varys/` | Settings (`config.json`), keys, models, certificates, logs. About 90 MB of models (wake word, speech, voice and person detection), and with `--local` about 620 MB more for the local voice and transcription. Face recognition, the sound detector and the turn detector (about 80 MB) download the first time Varys starts. |
| `~/Varys General/` | What you might read or change: routines, Varys's instructions (`AGENTS.md`), and `memory/profile.md`, which Varys fills in as it learns about you. Requests that aren't about a project run in this folder. |
| Claude Code | The Varys plugin: the `varys` MCP server, the `varys` skill and hooks. The hooks tell Varys about every session, ask permission prompts out loud and pass on each answer. `claude plugin disable varys@varys` turns it off. |
| Codex | The `varys` MCP server, the skill, its notify program and hooks, which setup trusts so Codex runs them without a review. |
| Gemini CLI, Cursor, OpenCode | When installed: the MCP server, the skill, and hooks (a plugin for OpenCode), so Varys lists their sessions and says when one finishes. |
| macOS, Windows | A small audio helper, compiled on your computer from `native/` with the system's own compiler. A Mac needs the Swift compiler (`xcode-select --install`). |

## Run it

| Command | What it does |
|---|---|
| `varys` | The Varys view: a live terminal screen of what Varys hears, sees and does. Starts Varys if it isn't running. |
| `varys start` | Runs Varys without the view and prints where things are. Add `--verbose` to see the trace as it happens. |
| `varys stop` | Stops it, from any terminal. |
| `varys status` | Whether it runs, what hears, sees and speaks in each place, and what each agent is doing. |
| `varys console` | Opens the console in your browser: devices, pairing a phone, the activity list. |
| `varys today` | Opens today's conversation with Varys in Claude Code. |

Varys doesn't start by itself when you log in. Start it once and it stays on.

There's no typing in the view; you talk to Varys. `?` lists its keys:

| Key | What it does |
|---|---|
| ↑ ↓, Enter | Pick a session and open it; on Varys, today's chat |
| `n` | Make a new routine, with Claude |
| `e` | Change how Varys behaves, with Claude |
| `d` | Pick the microphone, camera and speaker |
| `c` | Switch to the next camera |
| `w` | Turn this computer's own camera on or off |
| `o` | Open the console in the browser |
| `p` | Pair a phone: shows a code to scan |
| Tab | Switch between the flow and the log |
| `t` | Change the colours |
| Esc Esc | Quit (Ctrl+C quits at once) |

The console is at `http://localhost:8443/console/` and only opens on this computer. Its link carries a key, kept in `~/.varys/console-key`, so other accounts and programs on the computer can't use it. On a Mac, if macOS asks whether `node` may accept incoming network connections, choose Allow: phones get Varys's voice through it.

## Talk to it

Say "Hey Varys" ("Hi Varys", "Okay Varys" and "Varys" work too), then what you want. With OpenAI's voice, a live voice answers small talk at once and hands everything real to your agent. Varys decides where your words go:

- "Tell my-app the build is still red" goes to your open session in that project.
- "Start a task in my-app, list the files" starts a new run in that project's folder.
- Everything else goes to today's conversation: one Claude Code chat a day, in `~/Varys General`, called something like "Varys, Thursday Nov 12". It is told what's running and the time.

When your words go to a project's chat, Varys says where ("Sent to website."). "No, that was for you" brings them back. When something fails, Varys says so in one line, and "what just happened?" gets the reason.

Your agent's answer is spoken as it's written, sentence by sentence. Before it, a soft note means Varys heard you, and two low ticks mean the work is taking a while.

The conversation stays open for three minutes after the last answer, so "and tomorrow?" needs no wake word. It closes when you say "that's all" or "thanks Varys", when the camera sees you leave, or when it goes quiet.

| Say | What happens |
|---|---|
| Anything while it talks | It stops talking and listens ("okay" or "great" lets it go on) |
| "Stop", "cancel that", "never mind" | Stops the talking and the work behind it |
| "Wait", "hold on" | Stops the talking only |
| "Start fresh" | Forgets what the agent was told |

Outside a conversation, clear speech close to a device gets Varys's attention without the wake word. Said to it by name, it answers; when it isn't sure, it asks "Was that for me?"; a TV across the room is ignored. Once Varys knows your voice, only your voice gets its attention, so a TV or a guest is left alone. `varys trace` shows what it heard and didn't answer, and why.

Requests run with your own agent's settings: your permission rules, MCP servers and connectors. Claude Code runs in auto mode, so most steps go ahead without asking. Sending, deleting, pushing and paying are asked out loud first ("Claude wants to send an email to Sam. Allow?"), and so are the same steps in Codex runs. When a conversation ends, your agent notes anything lasting it learned, such as who "my sister" is, in `~/Varys General/memory/profile.md`, which every run reads.

## Your agent sessions

Varys knows every Claude Code session you have open (terminal, desktop app, IDE) through its hooks, and Codex, Gemini CLI, Cursor and OpenCode sessions through theirs.

**Talk to them.** "Tell my-app …" puts your words into the open session for that folder, and its answer is spoken with its name. "Tell it …" goes to the session you talked to last. Varys finds a session by its folder or by the name it checked in with, and asks when two fit. From a terminal: `varys tell --to my-app …`.

Claude Code takes your words through the inbox it gives every session (2.1.224 and later), and Codex through `codex queue` (0.149 and later). Gemini CLI and Cursor sessions are listed but can't take messages. A message from Varys counts like one from another session: it can't approve a permission prompt.

**Answer permission prompts out loud.** When a Claude Code or Codex session shows "Allow?", Varys reads it out, naming the session and the step: "Claude in backend wants to push the branch to GitHub. Allow?" Yes allows it, no denies it, and with no clear answer the prompt stays on screen. Tapping it on screen works too. When Claude Code's auto mode stops a step without a prompt, Varys asks just the same, and on a yes the step is tried again. Turn this off with `"conversation": { "spokenApprovals": false }`.

**See what each is doing.** Varys tells you when a session finishes or needs you. `varys agents` lists the open ones and what each is doing; `--hours 5` adds the ones that ended. A session can name itself with the `checkin` tool, and `varys agents rename my-app tester` names one by hand. While the camera sees nobody, what sessions say waits until you're back.

**Let them use Varys.** Every session gets Varys's MCP tools: `say`, `ask`, `look`, `now`, `watch`, `when`, `screen` and more. [How agents use Varys](agents.md) lists them and shows how to plug in any other agent.

## What it notices

Everything here runs on your computer, with small models, and uses no tokens while it waits.

**People and faces.** Someone coming in or leaving (`person_entered`, `person_left`). Once Varys has learned your face, it tells you from others. "This is Anna, remember her face" (or `varys learn face --name Anna`) teaches it someone else, and routines can run on `anna_arrived`. "Forget Anna" takes her out.

**Everyday things.** 79 kinds besides people (the COCO set: cats, dogs, cars, bicycles, cups, phones, laptops, books and more). "Tell me when the cat comes in" waits for `cat_appeared`, and `cell_phone_gone` fires once no phone has been seen for ten seconds. It knows what's in view, not where.

**Sounds.** `doorbell`, `knock`, `smoke_alarm`, `alarm_clock`, `phone_ringing`, `baby_crying`, `dog_barking`, `cat_meowing`, `glass_breaking` and `siren`. It keeps no audio. "Hey Varys, was that the doorbell?" gets an answer.

**Your screen.** As you start talking, Varys tells your agent the app in front, its window title, the text you selected and what you copied lately, so "what does this mean?" needs no copying. Passwords and keys are left out ([SECURITY.md](../SECURITY.md#what-leaves-your-computer)).

**Tell me when.** "Tell me when someone rings the doorbell", or to a session, "when I'm back at my desk, walk me through the diff". The `when` tool waits for any of the events above, a light coming on, or one of your own. When it happens, Varys says the line it was given, or runs your agent once to act ("when Anna gets here, text her the door is open"). A message to go out later can be approved once, as the wait is set. Each wait fires once and gives up after 12 hours. From a terminal: `varys when doorbell --say "Someone's at the door."`, and `varys when` alone lists the waits.

`varys now` shows what Varys senses right now.

## Devices and places

**The computer.** Varys hears and speaks through the computer's own microphone and speakers, whatever its sound settings use, so headphones and Bluetooth speakers are picked there.

| System | How |
|---|---|
| macOS | A helper built with Swift, with the echo cancelling FaceTime uses, so you can talk over Varys. From macOS 14.2 it also asks to record system audio, to keep music and videos out of what it hears. |
| Linux | PulseAudio or PipeWire (`pactl`, `parec`, `pacat`, in `pulseaudio-utils`) with their echo cancelling. With plain ALSA (`arecord`, `aplay`), Varys doesn't listen while it talks. |
| Windows | A helper built with the C# compiler that comes with Windows, using Windows' own echo canceller. |

**The camera.** `varys camera on` uses the computer's camera without a browser (on Linux and Windows it needs `ffmpeg`), and `varys camera off` stops it. The console page can turn a camera on instead.

**A phone.** Press `p` in the view, or Add a phone in the console, and scan the code with a phone on the same Wi-Fi. No app. The phone first shows the few taps that trust Varys's certificate, so its page opens without a warning, and `varys trust` lists them too and trusts the certificate on this computer. After that it joins by itself whenever it's on the Wi-Fi.

**Speakers and TVs.** Google, Nest and Chromecast speakers, Sonos and DLNA TVs on your Wi-Fi are found by themselves. Pick one with `d` in the view, in the console, or by saying "speak from the TV".

**Anything else.** A camera by its address, a USB camera on a computer without a screen, a Wyoming voice satellite, or any program that records or plays sound: `varys devices add` adds it, and [devices.md](devices.md) walks through each kind. A board without a browser pairs with a code from `varys pair` and talks [the device protocol](devices.md).

**Picking devices.** `varys use` shows which microphone, camera and speaker Varys uses; `varys use camera phone` picks one, and so does saying "use the phone camera". `auto` uses whichever is on.

**Places.** Everything is one place, `home`, by default. To keep a garage apart, with its own devices and routines, list places in `config.json`:

```json
"places": { "desk": { "devices": ["This computer"] }, "garage": { "devices": ["Garage phone"] } }
```

and give a routine `place: garage`. Or ask your agent "help me set up Varys": the `varys` skill knows how.

## Voices and languages

| Setting in `config.json` | Choices |
|---|---|
| `voice.textToSpeech.provider` | `openai` (default), `elevenlabs`, `kokoro` (on your computer) |
| `voice.speechToText.provider` | `openai` (default), `parakeet` (on your computer) |
| `openai.apiKey` | Or `OPENAI_API_KEY` |
| `elevenlabs.apiKey` | Or `ELEVENLABS_API_KEY`. Pick a voice with `voice.textToSpeech.elevenlabs.voice` |

`varys setup voice` changes these for you. A cloud voice falls back to the one on your computer when it can't be reached, so Varys can still say what's wrong.

Varys speaks English unless `"voice": { "language": "sv" }` (any language code) says otherwise. Your agent then answers in that language, and OpenAI's and ElevenLabs' voices speak it. The local voice is mainly English. The wake word and the few words Varys handles itself ("stop", "never mind", yes and no to "Allow?") are English for now; an answer to "Allow?" it doesn't understand is never taken as yes.

## Routines

A routine is a plain Markdown file in `~/Varys General/routines/` that says when it runs and what your agent should do. Make one by pressing `n` in the view, or just say it: "Every time I walk into the office, check my email and Slack and tell me what's new."

```markdown
---
on: doorbell
greeting: "Someone's at the door."
attach_frame: true
---
Look at the attached camera frame and say in one short sentence who is there.
```

Changes apply within a few seconds. `varys check` finds mistakes and lists the events routines run on, and `varys emit <event>` fires one by hand. The [routine format](../plugin/skills/varys/references/routine-format.md) has every setting, and [the examples](../plugin/skills/varys/references/examples/) are a good start.

## Settings

Everything lives in `~/.varys/config.json`, readable only by you. Most settings take effect the next time Varys starts; devices added with `varys devices add`, and routines, apply at once. The ones people change most:

| Setting | Default | What it does |
|---|---|---|
| `conversation.quietSeconds` | `180` | How long a conversation stays open after the last answer |
| `conversation.attention` | `true` | Close, clear speech gets Varys's attention without the wake word |
| `conversation.onlyYourVoice` | `true` | Once Varys knows your voice, only your voice counts |
| `conversation.spokenApprovals` | `true` | Ask "Allow?" out loud |
| `conversation.statusSounds` | `true` | Soft sounds instead of "On it." while it works |
| `conversation.tapes` | `true` | Keep a week of tapes of your conversations, as text |
| `vision.faces.enabled` | `true` | Learn and recognise faces |
| `sounds.enabled` | `true` | Listen for everyday sounds |
| `sounds.listen` | all | Which sounds count, such as `["doorbell", "smoke_alarm"]` |
| `macAudio`, `computerAudio` | `true` | Use the computer's own microphone and speaker; `false` uses the console page |
| `agent.default` | from setup | The agent Varys runs: `claude-code`, `codex` or `none` |
| `agent.claudeCode.remoteControl` | off | Show Varys's chats on claude.ai/code and in the Claude phone app |
| `voice.wakeWord` | | `threshold` (0.1), `boost` (2), `gain` (2), if "Hey Varys" is hard to trigger |

Settings are nested, so `conversation.attention` is `"conversation": { "attention": false }`.

## Commands

`varys help` lists them all and `varys help <command>` explains one.

| Command | What it does |
|---|---|
| `setup`, `doctor`, `update`, `uninstall` | Install, check and remove |
| `start`, `stop`, `status`, `view`, `today`, `console` | Run Varys |
| `say`, `ask`, `look`, `now`, `watch`, `when`, `learn`, `screen` | Speak, look and listen from a terminal or a script |
| `tell`, `agents`, `reset`, `trace` | Your agent sessions and what happened |
| `camera`, `use`, `devices`, `adapters`, `pair`, `trust` | Devices |
| `check`, `emit` | Routines |
| `permissions` | What Varys may use |

`hooks`, `notify`, `approve`, `allowed` and `mcp` are called by your agents; setup connects them.

## When something's wrong

- **`varys doctor`** checks every part and prints a fix for anything wrong: the config, your agents' versions and login, the plugin, the keys, your routines. While Varys runs it also checks the devices, today's audio and your open sessions. It changes nothing.
- **`varys start --verbose`** prints the microphone level, what was heard and wake-word near misses.
- **`varys trace`** prints the last conversation: what was heard, what your agent was asked, the tools it used and what it answered. It leaves out your profile and what Varys ignored, so you can paste it into an issue. `--all` prints the whole day, `--timing` how fast Varys answered.
- **Hard to wake?** Lower `voice.wakeWord.threshold` or raise `boost`.
- **A line starting with `!`** at start says what's off and why, such as a missing key or model.

Found a bug? [Open an issue](https://github.com/JanyKoulen/Varys/issues) with what `varys doctor` prints.

## Accounts and costs

Varys runs the unmodified `claude` or `codex` command, signed in with your own account. It never reads their login or tokens, so what your agent does counts toward your own plan, as if you had typed it. Routines that run often use more.

While Varys waits, it uses nothing: no plan, no tokens. The voice uses your own OpenAI or ElevenLabs key, billed by them. Most of it is OpenAI's live voice, which is charged for the audio it hears and speaks while a conversation is open, so it costs more than transcription and speech alone. Local voices cost nothing.

Working on Varys itself? See [CONTRIBUTING.md](../CONTRIBUTING.md).

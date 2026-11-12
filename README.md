# Varys

Varys gives the coding agent you already use (Claude Code first, Codex next) eyes, ears and a voice.

It watches for events from your camera and microphone, such as you walking in or saying "Hey Varys", and hands them to your agent. The agent does the actual work with its own tools and your own subscription. Varys speaks the results back to you.

Varys runs on your computer (macOS, Linux and Windows). A phone on the same Wi-Fi can be added as an extra camera, microphone and speaker.

## Privacy

Varys has no server of its own and collects nothing. Wake word detection, person detection and sound detection run on your computer, and so does speech-to-text with local voices. Some features send data to a provider you choose: a voice conversation goes to your voice provider, and a routine that asks your agent to look at a camera frame sends that frame to your agent's model. Keys and settings stay on your machine. Outside a conversation, clear speech close to a device is turned into text (on your computer, or by OpenAI if you use OpenAI transcription) to decide whether it was meant for Varys; `"conversation": { "attention": false }` in `config.json` turns that off, so only the wake word opens a conversation. To tell your voice from a TV's, Varys learns it on your computer from the times you say "Hey Varys" or call it by name, and keeps it in `~/.varys/your-voice.json` as numbers that describe the voice, never as audio; delete the file to have it learn again, or set `"conversation": { "onlyYourVoice": false }` to turn this off. Varys keeps a trace of the last seven days in `~/.varys/logs/` (what it heard, what it asked your agent and what the agent did), readable only by you, so you can see what happened. It also keeps a tape of each run for seven days in `~/.varys/tapes/`, readable only by you: when speech was heard, the words made of it, what the voice provider sent and where your words went, never the audio. `npm run replay` plays a tape again in the tests to see how Varys does with it now; `"conversation": { "tapes": false }` records none.

## Status

Early and experimental. The pieces below work, but expect rough edges.

## Try it

You need Node.js 22 or newer, Chrome, [Claude Code](https://code.claude.com) 2.1.224 or later, signed in with your Claude account (run `claude` once and log in), and an OpenAI API key for the voice.

**1. Install.** Run these, and every `npx varys …` command below, inside the Varys folder. Elsewhere, `npx` looks for a `varys` package on npm and fails with `ENOVERSIONS`.

```sh
git pull                  # first time: git clone https://github.com/JanyKoulen/Varys.git && cd Varys
npm install
npm run build
npx varys
```

**2. Set up.** The first time, `npx varys` runs a short guided setup in the terminal. It checks Claude Code and connects it, asks which voice you want (OpenAI's, or the voices on this computer), takes your OpenAI key in a hidden field and checks it, and asks what Varys should call you. Then it starts Varys, opens a browser tab once so Varys can use the camera, has Varys say hi, asks you to say "Hey Varys", and ends in the live view. Esc skips any step. `npx varys setup` goes through it again and keeps what you set. Without a terminal, or with any option such as `--local`, setup runs straight through as described below.

Varys uses the OpenAI key for its voice and for transcribing what you say. To add the key by hand, get one at [platform.openai.com/api-keys](https://platform.openai.com/api-keys), open `~/.varys/config.json` (setup created it, and only you can read it), and put your key between the empty quotes:

```json
"openai": { "apiKey": "" },
```

Setting `OPENAI_API_KEY` in your shell profile works too. Setup and start say which of the two they found, and a missing, placeholder or rejected key shows up as a `!` line with what to do.

**3. Start.** After setup, `npx varys` opens the live view and starts Varys if it isn't running. To run Varys without the view:

```sh
npx varys start
```

To use `varys` from any folder, run `npm link` once inside the Varys folder. After that, `varys start`, `varys say …` and the other commands work everywhere.

**Without a clone.** `npm install -g github:JanyKoulen/Varys` installs Varys as the `varys` command from GitHub (with your own GitHub access while the repository is private), and npm builds it on the way. A file works too: `npm pack` in a Varys folder makes `varys-0.0.0.tgz`, and `npm install -g ./varys-0.0.0.tgz` installs it anywhere. Then run `varys` for the setup. Setup points Claude Code's Varys plugin at that installed copy, so installing a newer one the same way updates every session.

No key? Run `npx varys setup --local` instead, and the voice and transcription run on your computer.

**Other voices.** `config.json` picks the voice and the transcription by name: `"voice": { "textToSpeech": { "provider": "openai" }, "speechToText": { "provider": "openai" } }`. Voices are `openai` (the default), `kokoro` (on your computer) and `elevenlabs`; transcriptions are `openai` (the default) and `parakeet` (on your computer). Each reads its own settings next to it, such as `"textToSpeech": { "provider": "elevenlabs", "elevenlabs": { "voice": "<voice ID>" } }`. For ElevenLabs, put your key in `"elevenlabs": { "apiKey": "" }` or set `ELEVENLABS_API_KEY`; `voice` takes the ID of any of your ElevenLabs voices, and `model` is `eleven_flash_v2_5`, its fastest, unless you set another. A cloud voice is backed up by the voice on your computer, as OpenAI's is. Each provider is one file in `src/voice/text-to-speech/` or `src/voice/speech-to-text/`, listed once in the `providers.ts` beside it, so adding another changes nothing else.

**Your language.** Varys speaks English unless `"voice": { "language": "sv" }` (any language code, such as `de` or `pt-BR`) says otherwise. Then Claude Code or Codex writes its spoken answers in that language, the live voice replies in it, OpenAI's transcription expects it (`voice.speechToText.openai.languages` lists several), and ElevenLabs' voice speaks it. Pick a voice that speaks the language: OpenAI's and ElevenLabs' speak many, the local Kokoro voice mainly English. Varys's own short lines, such as "On it.", and the spoken commands it knows by heart, such as "stop", are still English.

**`varys setup`** creates `~/.varys`, downloads the local models Varys needs to hear and see you (wake word, speech detector, voice recognition and person detector, about 90 MB; with `--local` also the Kokoro voice and Parakeet speech recognition, about 620 MB more) and adds `walk-in.md`, a routine that greets you when you walk in. It connects Varys to Claude Code by installing the Varys plugin, which brings Varys's tools (the varys MCP server), its skill and its hooks to every session. The hooks tell Varys about every session you have, tell each new session that it can reach you out loud while Varys runs, ask you out loud when a session wants permission, and pass on each session's answer. The plugin is in `plugin/`, and this folder is also its marketplace, so Claude Code reads it in place: updating Varys updates the plugin. `claude plugin install varys --marketplace <this folder>` installs the same plugin by hand, and `claude plugin disable varys@varys` turns it off. Codex gets the varys MCP server, the skill and its notify program. Restart open Claude Code sessions afterwards (quit and reopen the desktop app) so they load the plugin. Setup creates `~/Varys General`, the folder for everything you might read or change: your routines, Varys's instructions (`AGENTS.md`) and an empty `memory/profile.md` for Claude to fill in. General requests run there too, so their Claude Code sessions show up under that folder in `claude --resume` and the desktop app. Settings, keys, models and logs stay in `~/.varys`. An older Varys kept routines and the profile in `~/.varys`; setup and start move them over, overwriting nothing. If an older Varys added a `claude` alias to your shell file, setup takes those two lines out, after backing the file up. Everything starts as one place; to add more, see step 6 below. Setup ends by running `varys doctor`. Running it again is safe: it keeps your config, routines and profile, points the plugin at the copy of Varys you ran it from, and takes out the MCP server, hooks and skill copy that an older setup added to Claude Code one by one. The sound detector and face recognition (about 70 MB) download in the background the first time Varys starts, and those features switch on once they're in. With OpenAI's voice, the backup when OpenAI can't be reached is the computer's own voice (`say` on a Mac, `espeak-ng` on Linux if installed), so Varys can still say what's wrong. You should see `Model ready: …` for each model, `✓` lines from the check and `Setup finished.` On Windows, unpacking the models uses the `tar` that ships with Windows 10 and later.

**`varys doctor`** checks each piece and prints a fix for anything wrong: the config, Claude Code's version (2.1.224 or later, for messages to sessions), login and auto mode, whether Claude Code has the Varys plugin from this copy of Varys and nothing left over from an older setup (for Codex: the varys MCP server and its notify program), the OpenAI key (it asks OpenAI whether the key works), your routines and the profile's size. While Varys runs, it also checks that a camera and a microphone are sending, which microphone, camera and speaker each place uses, whether today's audio calls to devices worked, and that each open Claude Code session can take your words (it connects to the session's inbox without sending anything). It changes nothing, so run it whenever something seems off.

**`varys start`** prints where to go and what's on:

```
Varys is running.
  Console: http://localhost:8443/console/  (open it on this computer)
  Phones:  https://192.168.1.50:8443/sensor/  (pair a phone from the console)
  Status:  person detection on, openai voice, "Hey Varys" on (openai transcription), Claude Code ready
Press Ctrl+C to stop.
```

Any line starting with `!` says what is switched off and why (a missing model, key or login). Typing just `varys` instead opens a live view in the terminal: the voice's state, your agents and sessions and what they need, routines, devices grouped by place, a small picture of what the camera sees, and step by step what Varys sends to agents and what comes back. There is no typing in it; you talk to Varys. Each request Varys starts is listed with the folder it runs in (the general folder or a project's), and turns red when it needs you. Keys: ↑↓ and Enter reopen a session, a request Varys started, or Varys's own conversation in a new Terminal window, `n` and `e` open Claude Code set up to make a routine or change how Varys behaves, `d` opens a devices panel where ↑↓ picks mic, camera or speaker and ←→ picks the device for it (or auto), kept for the next start, `c` switches camera, `p` shows a QR code to pair a phone, `t` changes the colours, Tab shows the log. Enter starts Varys if it isn't running, and Esc quits.

Then:

1. Open the console link in Chrome. On this computer it is plain `http://localhost`, which browsers already allow to use the camera and microphone, so there is no certificate warning; phones and other computers are sent to `https`. On macOS, if a window asks whether `node` may accept incoming network connections, choose **Allow**: phones get Varys's voice through it.
2. Under **This computer**, click **Start camera and microphone** and allow access. **Test speaker** should play a sound. Keep the tab open. On a Mac, Varys hears and speaks through the Mac's own microphone and speakers, with the echo cancelling FaceTime uses, so its voice doesn't depend on the Chrome tab. They show up as **Mac speakers and mic**, while the camera still comes from the console page. Setup builds a small helper with the Mac's Swift compiler while the models download (`xcode-select --install` if it's missing; about half a minute, once; nothing to download or sign), and macOS asks once, the first time Varys starts, whether your terminal may use the microphone. If setup couldn't build it, the next start tries again. Without the compiler or that permission, Varys says so and uses the console page as before. From macOS 14.2 on, macOS also asks once whether your terminal may record system audio: Varys uses what the Mac plays to keep music and videos out of what it hears (with headphones they never reach the microphone anyway). Without that permission, Varys works as before, and `varys doctor` says how to allow it once Varys notices. `"macAudio": false` in `config.json` always uses the page. On Linux and Windows, Varys does the same with the computer's own microphone and speakers, shown as **Computer speakers and mic**, so no browser tab has to stay open for its voice and a box without a screen works too. On Linux it uses the sound system's own tools. With PulseAudio or PipeWire, as on most desktops (`pactl`, `parec` and `pacat`, in `pulseaudio-utils`), it loads their echo cancelling while it runs, so Varys doesn't hear itself and you can talk over it. With plain ALSA (`arecord` and `aplay`, in `alsa-utils`) there is no echo cancelling, so Varys doesn't listen while it talks; with headphones, or a speakerphone that cancels echo itself, `"computerAudio": { "noEcho": true }` keeps it listening. On Windows the first start builds a small helper with the C# compiler that comes with Windows (a few seconds, once); it has no echo cancelling yet, so the same applies. `"computerAudio": { "microphone": "…", "speaker": "…" }` picks devices by the sound system's names (`pactl list short sources` and `pactl list short sinks` on Linux, the names in Sound settings on Windows), and `"computerAudio": false` always uses the page.
3. Walk out of the camera's view for about 10 seconds and come back. In the terminal and the console's **Activity** list you should see `someone came in`, then Varys says "Welcome back" straight away, then `running walk-in with Claude Code…`. The agent's reply follows when it finishes.
4. Say "Hey Varys, what's the weather like today?" ("Hi Varys", "Okay Varys" and "Varys" work too). The log shows `heard Hey Varys on This computer, listening…`, then `handing it to Claude…`, and Varys answers. If nothing is logged, `npx varys start --verbose` prints the microphone level, speech, and wake-word near-misses. A microphone that stays silent warns once.
5. Optional: **Add a phone** shows a QR code. Scan it with a phone on the same Wi-Fi to use its camera, microphone and speaker too. Anything else that can open a secure WebSocket on the same network, such as a Raspberry Pi with a USB speakerphone or a small board with a microphone, can join the same way without a browser: `npx varys pair` prints a one-time code, and [docs/devices.md](docs/devices.md) describes how a device talks to Varys, with a working example for a Linux board.
6. Under **Microphone, camera and speaker**, pick which device Varys hears, sees and speaks through, like choosing devices in a video call: the Mac's microphone with the phone's camera, for example. **Automatic** uses one that is on. `npx varys use camera phone` does the same from a terminal, and so does saying "use the phone camera". Everything is one place by default. To keep, say, the garage apart, with its own devices and routines, list places in `config.json`: `"places": { "desk": { "devices": ["This computer"] }, "garage": { "devices": ["Garage phone"] } }`, and give a routine `place: garage`. Or ask Claude "help me set up Varys": the varys skill knows how to add devices, places and routines.

**Conversations.** "Hey Varys" opens a conversation on that device. With an OpenAI key, a live voice (GPT-Live) listens and replies at once: it answers small talk itself and hands everything real to Varys, which decides where your words go:

- "Tell my-app the build is still red" puts them into that open session (see below).
- "Start a task in my-app, list the files" starts Claude Code in that project's folder.
- "What's running?" is answered from the list of sessions, without a Claude run.
- Anything else goes to the conversation's own Claude Code, in `~/Varys General`.

Claude Code's answer is spoken word for word as it writes it, sentence by sentence, in Varys's one voice; the live voice never rewords it. Follow-ups need no wake word: the conversation stays open for three minutes after Varys last answered (`conversation.quietSeconds`, default 180), so "and tomorrow?" keeps its context. It closes, with a soft tone, when you say "that's all" or "thanks Varys", when the camera sees you leave, or when it goes quiet. "Start fresh" forgets what Claude was told. Talking over Varys stops it ("stop" or "wait" does too), while "okay" or "great" lets it go on. Without a key, local speech-to-text takes the same path, without the instant small-talk replies.

Varys understands requests in any language its speech-to-text knows, but the wake word and the spoken commands it handles itself (such as "stop", "what's running?", "use the phone camera", "back to Varys" and yes or no to "Allow?") are English for now. Said in another language, they are passed on like any other request; an answer to "Allow?" that Varys doesn't understand is never taken as yes.

Requests run with your own Claude Code settings: the permission rules, MCP servers and connectors you already use (`agent.conversationTools`, default `[{ "kind": "user" }]`), in Claude Code's auto mode, so most steps go ahead without asking. Claude Code also gets Claude in Chrome, for websites without a connector. Sending, deleting, pushing and paying are asked out loud ("Claude wants to send an email to Sam. Allow?"). When a conversation ends, Claude gets one quiet last turn to note anything lasting it learned, such as who "my sister" is, in its short profile of you (`~/Varys General/memory/profile.md`), which every Varys run reads. Routines with `phrases`, such as "good night", still run when you say them.

Outside a conversation, clear speech close to a device gets Varys's attention without the wake word. Said to it by name, it is answered; a question or request it isn't sure about gets "Was that for me?"; a TV or music across the room is ignored. After you have said "Hey Varys" a few times, Varys knows your voice: from then on only your voice gets its attention or reaches your agent, so a TV as loud as you, a podcast or a guest is left alone, in a conversation too. Whatever Varys hears and doesn't answer is in `varys trace` with the reason. `"conversation": { "attention": false }` turns this off (see [Privacy](#privacy)).

**Tell me when…** "Hey Varys, tell me when someone rings the doorbell", or, to a Claude Code session, "when I'm back at my desk, walk me through the diff". The varys `when` tool waits for something Varys can sense: someone coming in or leaving (`person_entered`, `person_left`), the light coming on, one of the sounds above, or a custom event. Nothing runs and no tokens are used while it waits. When it happens, Varys says the line it was given, and a session that asked gets a message in its inbox, so it picks up where it left off. Each wait fires once and gives up after 12 hours (at most a day). `varys when doorbell --say "Someone's at the door."` does the same from a script, and `varys when` lists what Varys is waiting for.

**Answer permission prompts by voice.** When any Claude Code session (terminal, desktop app, IDE, or a run Varys started) shows "Allow?", its `PermissionRequest` hook (`varys approve`) asks you out loud, naming the session and the action: "Claude in backend wants to push the branch to GitHub. Allow?". A spoken yes allows it and a no denies it. If the answer is unclear Varys asks once more, and with no clear answer, or when Varys isn't running, the prompt simply stays on screen. Tapping the prompt on screen also works: Varys sees the session move on and stops asking.

**Talk to your open Claude Code sessions.** "Tell my-app …" puts your words into the running session for that folder, in the terminal or the desktop app, and its answer (the last message of its turn) is said out loud with its name. "Tell it …" goes to the session you last talked to, and `varys tell --to my-app …` does the same from a terminal. Varys writes to the session's own inbox, the one Claude Code 2.1.224 and later give every session for [messages from your other sessions](https://code.claude.com/docs/en/cross-session-messaging), so there is no flag or alias to set, and no extra run of an agent in between. It matches a session by its folder or the name it checked in with ("tell the tester…"); when two sessions fit, it asks which one you mean rather than guessing. A message from Varys counts like one from another session: it can't approve a permission prompt, and a session that skips permission prompts holds it until you approve it there. Codex sessions can't take messages yet. While the camera sees nobody in the room, what sessions say waits and is said when you come back.

**Hear the house.** A small model on your computer (CED-tiny, 6 MB) listens to each place's microphone for everyday sounds: `doorbell`, `knock`, `smoke_alarm`, `alarm_clock`, `phone_ringing`, `baby_crying`, `dog_barking`, `cat_meowing`, `glass_breaking` and `siren`. Each one it hears is logged (`heard a doorbell (doorbell on Home, 72% sure)`), kept with the last few things that happened, which the live voice gets when a conversation opens, so "Hey Varys, was that the doorbell?" gets an answer, and runs any routine with that `on:`, such as [doorbell.md](plugin/skills/varys/references/examples/doorbell.md), which looks at the camera and says who is there. The live view shows what the microphone hears right now (`♪ speech · music`). It checks two seconds of sound once a second, skips a quiet room and anything Varys says itself, and keeps no audio. `"sounds": { "listen": ["doorbell", "smoke_alarm"] }` in `config.json` picks which sounds count, and `"sounds": { "enabled": false }` turns it off.

**See what each session is doing.** Varys learns about every Claude Code session from its hooks (terminal, desktop app, VS Code), and about Codex sessions from Codex's notify program. `varys agents` lists the open ones, named by their folder ("my-app"; a desktop app chat without a project is "Claude" plus its first request), with whether each is working, done and waiting for you, asking for approval or idle, and its last line. `varys agents --hours 5` lists every session active in the last five hours, ended ones too. A session can name itself with the `checkin` tool ("tester in my-app"), and `varys agents rename my-app tester` names one. Sessions without an inbox (Codex, or a Claude Code before 2.1.224) are listed as unable to take messages. Varys also keeps a shelf for the day in `~/.varys/places/home/shelf.json`: the sessions, the tasks Varys started and what you asked, each dropping off a day after it last changed.

`npx varys start --verbose` also shows what Varys heard, camera problems, and a timing line for each routine run: fired, agent started, each tool, each time it speaks, and finished. Without `--verbose` all of that still goes to today's trace in `~/.varys/logs/`, together with the whole prompt and answer of every agent run and why each conversation ended. `npx varys trace` prints the last conversation, ready to paste into a bug report; `--all` prints the whole day, and `--timing` how fast Varys answered over the last week, step by step (`--timing --since-start` for only since Varys last started, e.g. after an update). If your voice is quiet or the wake word is hard to trigger, `voice.wakeWord` in `config.json` can lower `threshold` (default 0.1), raise `boost` (default 2) or raise `gain` (default 2; `1` leaves the volume unchanged). Routines live in `~/Varys General/routines/` as Markdown files ([format](plugin/skills/varys/references/routine-format.md)). After editing one, run `npx varys check`. Changes apply within a few seconds, without a restart. Your agent can talk too: `npx varys say "The build is green"`, or the `say`, `look` and `ask` tools that the Varys plugin gives Claude Code. A routine speaks during the run with `mcp: varys/say`, and can say a fixed line the moment it fires with `greeting`.

## Accounts and costs

Varys uses the Claude Code or Codex you already have, signed in with your own account, and runs the unmodified `claude` or `codex` command. It never reads or handles their login or tokens, so what the agent does counts toward your own plan or API usage, as if you had typed it. Routines that run often use it up faster. The voice uses your own OpenAI key, billed by OpenAI, unless you choose local voices. Most of that is the live voice: OpenAI charges it for the audio it hears and speaks while a conversation is open (up to three minutes after the last answer, by default), so it costs more than transcription and speech alone; see OpenAI's pricing page for current rates. With local voices there is no live voice and no voice cost. Talking to open sessions uses Claude Code's cross-session messaging; a message you send a session counts toward your usage like a prompt you type.

## Development

Requires Node.js 22 or newer and [gitleaks](https://github.com/gitleaks/gitleaks#installing) on your `PATH`.

```sh
npm install
npm run lint
npm run typecheck
npm test
npm run build
npm run check:secrets
```

`npm install` sets up a pre-commit hook (lefthook) that scans staged changes for secrets and lints them.

## License

[MIT](LICENSE)

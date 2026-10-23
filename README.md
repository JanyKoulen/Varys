# Varys

Varys gives the coding agent you already use (Claude Code first, Codex next) eyes, ears and a voice.

It watches for events from your camera and microphone, such as you walking in or saying "Hey Varys", and hands them to your agent. The agent does the actual work with its own tools and your own subscription. Varys speaks the results back to you.

Varys runs on your computer (macOS, Linux and Windows). A phone on the same Wi-Fi can be added as an extra camera, microphone and speaker.

## Privacy

Varys has no server of its own and collects nothing. Wake word detection, speech-to-text and person detection run on your computer. Some features send data to a provider you choose: a voice conversation goes to your voice provider, and a routine that asks your agent to look at a camera frame sends that frame to your agent's model. Keys and settings stay on your machine. Varys keeps a trace of the last seven days in `~/.varys/logs/` (what it heard, what it asked your agent and what the agent did), readable only by you, so you can see what happened.

## Status

Early and experimental. The pieces below work, but expect rough edges.

## Try it

You need Node.js 22 or newer, Chrome, [Claude Code](https://code.claude.com) signed in with your Claude account (run `claude` once and log in), and an OpenAI API key for the voice.

**1. Install.** Run these, and every `npx varys …` command below, inside the Varys folder. Elsewhere, `npx` looks for a `varys` package on npm and fails with `ENOVERSIONS`.

```sh
git pull                  # first time: git clone https://github.com/JanyKoulen/Varys.git && cd Varys
npm install
npm run build
npx varys setup
```

**2. Add your OpenAI key.** Varys uses it for its voice and for transcribing what you say. Get one at [platform.openai.com/api-keys](https://platform.openai.com/api-keys), open `~/.varys/config.json` (setup created it, and only you can read it), and put your key between the empty quotes:

```json
"openai": { "apiKey": "" },
```

Setting `OPENAI_API_KEY` in your shell profile works too. Setup and start say which of the two they found, and a missing, placeholder or rejected key shows up as a `!` line with what to do.

**3. Start:**

```sh
npx varys start
```

To use `varys` from any folder, run `npm link` once inside the Varys folder. After that, `varys start`, `varys say …` and the other commands work everywhere.

No key? Run `npx varys setup --local` instead, and the voice and transcription run on your computer.

**`varys setup`** creates `~/.varys`, downloads the local models (person detector, wake word, speech detector, and the Kokoro and Parakeet voices, about 770 MB in total, so give it a few minutes), and adds two routines: `walk-in.md`, which greets you when you walk in, and `talk.md`, which answers "Hey Varys, …". It also connects Varys to Claude Code and adds hooks so Claude Code (and Codex) can tell you out loud when a session has finished or needs you, for example "Claude Code finished in api and is waiting for you." `npx varys hooks remove` takes the hooks out again. It creates an empty `~/.varys/agent/memory/profile.md` for the agent to fill in. If an older Varys added a `claude` alias for its channel to your shell file, setup takes those two lines out again, after backing the file up. Setup ends by running `varys doctor`. Running setup again is safe: it keeps your config, routines and profile, and points the MCP server and hooks at the copy of Varys you ran it from. You should see `Model ready: …` for each model, `✓` lines from the check and `Setup finished.` On Windows, unpacking the models uses the `tar` that ships with Windows 10 and later.

**`varys doctor`** checks each piece and prints a fix for anything wrong: the config, Claude Code's version, login and auto mode, whether the varys MCP server and the hooks point at this copy of Varys, the OpenAI key (it asks OpenAI whether the key works), your routines (with the agent and model each one runs on, and whether a walk-in greets you the moment you are seen) and the profile's size. While Varys runs, it also checks that a camera and a microphone are sending. It changes nothing, so run it whenever something seems off.

**`varys start`** prints where to go and what's on:

```
Varys is running.
  Console: https://localhost:8443/console/  (open it on this computer)
  Phones:  https://192.168.1.50:8443/sensor/  (pair a phone from the console)
  Status:  person detection on, openai voice, "Hey Varys" on (openai transcription), Claude Code ready
Press Ctrl+C to stop.
```

Any line starting with `!` says what is switched off and why (a missing model, key or login).

Then:

1. Open the console link in Chrome. The first time, Chrome warns about the certificate; Varys made it on your computer, so continue.
2. Under **This computer**, pick your camera, microphone and speaker, click **Start camera and microphone** and allow access. **Test speaker** should play a sound. Keep the tab open.
3. Walk out of the camera's view for about 10 seconds and come back. In the terminal and the console's **Activity** list you should see `someone came in`, then Varys says "Welcome back" straight away, then `running walk-in with Claude Code…`. The agent's reply follows when it finishes.
4. Say "Hey Varys, what's the weather like today?" ("Hi Varys", "Okay Varys" and "Varys" work too). Activity shows `heard Hey Varys on This computer, listening…`, then `heard a request`, then `running talk with Claude Code…`, and Varys answers. If nothing is logged, `npx varys start --verbose` prints the microphone level, speech, and wake-word near-misses. A microphone that stays silent warns once.
5. Optional: **Add a phone** shows a QR code. Scan it with a phone on the same Wi-Fi to use its camera, microphone and speaker too.
6. Under **Microphone, camera and speaker**, pick which device Varys hears, sees and speaks through, like choosing devices in a video call: the Mac's microphone with the phone's camera, for example. **Automatic** uses one that is on. `npx varys use camera phone` does the same from a terminal, and so does saying "use the phone camera". Everything is one place by default. To keep, say, the garage apart, with its own devices and routines, list places in `config.json`: `"places": { "desk": { "devices": ["This computer"] }, "garage": { "devices": ["Garage phone"] } }`, and give a routine `place: garage`.

**Conversations.** `varys setup` turns on conversations: "Hey Varys" opens one on that device, and Claude Code itself answers you. What you say is transcribed and handed to Claude Code word for word, and its answer is spoken as it wrote it, in Varys's one voice, so nothing in between shortens or rewords it. Follow-ups need no wake word, even after a pause of a few minutes. Talking over Varys stops it ("stop" or "wait" does too), while "okay" or "great" lets it go on. Requests run with your own Claude Code settings: the permission rules, MCP servers and connectors you already use (`agent.conversationTools`, default `[{ "kind": "user" }]`). They run in Claude Code's auto mode, so most steps go ahead without asking. Sending, deleting, pushing and paying (for example sending an email, `rm`, `git push`) are always asked out loud in the conversation ("Claude wants to send an email to Sam. Allow?") and a spoken yes lets them run. Routine runs are kept as Claude Code sessions, so `claude --resume` in `~/.varys/agent` shows them. Claude Code starts the moment "Hey Varys" is heard and stays running through the conversation, so follow-ups like "and tomorrow?" keep their context; after 10 minutes without a request it closes and the next conversation starts fresh. To start fresh sooner, say "start fresh" or "clear the cache", or run `varys reset`. A conversation closes, with a soft tone, when you say "that's all" or "thanks Varys", when the camera sees you leave, or three minutes after Varys last answered while Claude Code isn't working (`"quietSeconds"`, default 180). Speech Varys doesn't answer, such as music or TV in the room, keeps it open for at most a minute longer. Outside a conversation, clear speech close to a device gets Varys's attention without the wake word: said to it by name, it is answered; a question or request it isn't sure about gets "Was that for me?"; a TV or music across the room is ignored. Close speech is turned into text with your speech-to-text setting (local, or OpenAI with a key) to decide; `"attention": false` turns this off. Whatever Varys hears and doesn't answer is in `varys trace` with the reason. When a conversation ends, Claude Code gets one quiet last turn to note anything lasting it learned, such as who "my sister" is, in its short profile of you (`~/.varys/agent/memory/profile.md`), which every Varys run reads. With an OpenAI key and OpenAI voices, a GPT-Live voice listens and replies at once: it answers small talk itself and hands everything real to Varys, which decides where the words go. "Tell the game…" puts them into that open session, "start a task in the game…" starts Claude Code in that project's folder, "what's running?" is answered from the shelf, and anything else goes to the conversation's own Claude Code. Claude Code's answer is still said word for word in Varys's voice; the live voice only knows what was said, so it never rewords it. Without a key, local speech-to-text takes the same path without the instant replies. An older config with a `conversation` mode is updated on start.

**Answer permission prompts by voice.** When any Claude Code session (terminal, desktop app, IDE, or a run Varys started) shows "Allow?", its `PermissionRequest` hook (`varys approve`, installed by `varys setup` or `varys hooks install`) asks you out loud, naming the session and the action: "Claude in backend wants to push the branch to GitHub. Allow?". A spoken yes allows it and a no denies it. If the answer is unclear Varys asks once more, and with no clear answer, or when Varys isn't running, the prompt simply stays on screen. Tapping the prompt on screen also works: Varys sees the session move on and stops asking.

**Talk to your open Claude Code sessions.** Saying "tell my-app the build is still red" puts your words into the running session for that folder, in the terminal or the desktop app, and its answer (the last message of its turn) is said out loud. "Tell it…" goes to the session you last talked to. Varys writes to the session's own inbox, the one Claude Code 2.1.224 and later give every session for [messages from your other sessions](https://code.claude.com/docs/en/cross-session-messaging), so there is no flag or alias to set; `varys tell --to my-app …` does the same from a terminal. Varys passes these on itself, without a run of the voice agent, and matches a session by its name or role ("tell the tester…"). When two sessions fit, it asks which one you mean rather than guessing. A message from Varys counts like one from another session: it can't approve a permission prompt, and a session that skips permission prompts holds it until you approve it there. Codex sessions can't take messages yet. Say "let me talk to the reviewer" to send everything to one session until you say "back to Varys" or the conversation goes quiet, and "check on all of them" for a summary from the status board. What sessions say comes back in turn with their name: replies soon, progress updates at the next pause and together, and news marked `fyi` only when you check in. While the camera sees nobody in the room, their news waits and is said when you come back.

**See what each session is doing.** Varys learns about every Claude Code session from its hooks (terminal, desktop app, VS Code), and about Codex sessions from Codex's notify program. `varys agents` lists the open ones, named by their folder ("my-app"; a desktop app chat without a project is "Claude" plus its first request), with whether each is working, done and waiting for you, asking for approval or idle, and its last line. `varys agents --hours 5` lists every session active in the last five hours, ended ones too. A session can name itself with the `checkin` tool ("tester in my-app"), and `varys agents rename my-app tester` names one. Sessions without an inbox (Codex, or a Claude Code before 2.1.224) are listed as unable to take messages. Varys also keeps a shelf for the day in `~/.varys/places/home/shelf.json`: the sessions, the tasks Varys started and what you asked, each dropping off a day after it last changed. Run `varys hooks install` again to get the session hooks.

`npx varys start --verbose` also shows what Varys heard, camera problems, and a timing line for each routine run: fired, agent started, each tool, each time it speaks, and finished. Without `--verbose` all of that still goes to today's trace in `~/.varys/logs/`, together with the whole prompt and answer of every agent run and why each conversation ended. `npx varys trace` prints the last conversation, ready to paste into a bug report; `--all` prints the whole day. If your voice is quiet or the wake word is hard to trigger, `voice.wakeWord` in `config.json` can lower `threshold` (default 0.1), raise `boost` (default 2) or raise `gain` (default 2; `1` leaves the volume unchanged). Routines live in `~/.varys/routines/` as Markdown files ([format](skills/varys/references/routine-format.md)). After editing one, run `npx varys check`. Changes apply within a few seconds, without a restart. Your agent can talk too: `npx varys say "The build is green"`, or the `say`, `look` and `ask` tools that setup registers with Claude Code. A routine speaks during the run with `mcp: varys/say`, and can say a fixed line the moment it fires with `greeting`.

## Accounts and costs

Varys uses the Claude Code or Codex you already have, signed in with your own account, and runs the unmodified `claude` or `codex` command. It never reads or handles their login or tokens, so what the agent does counts toward your own plan or API usage, as if you had typed it. Routines that run often use it up faster. The voice uses your own OpenAI key, billed by OpenAI, unless you choose local voices. Talking to open sessions uses Claude Code's cross-session messaging; a message you send a session counts toward your usage like a prompt you type.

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

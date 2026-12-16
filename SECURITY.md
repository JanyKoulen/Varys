# Security

Varys listens to a microphone, watches cameras and hands what you say to a coding agent that can act on your computer. This page says what it trusts, what it keeps, what leaves your computer, and how to report a problem.

## At a glance

- **No account, no cloud service, no telemetry.** Varys runs on your computer and has no server of its own.
- **Waiting is local.** The wake word, your voice, faces, people, things and sounds are picked out by small models on your computer. Nothing goes out until speech seems meant for Varys or one of your routines runs.
- **It never records audio or video.** It keeps a week of text transcripts, readable only by you.
- **What leaves goes to providers you chose:** your agent's model (such as Anthropic for Claude Code) and, if you picked one, your voice provider (OpenAI or ElevenLabs). [What leaves your computer](#what-leaves-your-computer) has every case.
- **Risky steps are asked first.** In Varys's own runs, sending, deleting, pushing and paying wait for your yes. Your other sessions keep their own permission settings.
- **Only you get in.** The console opens only on this computer, with a key. Phones and boards pair with a one-time code. Varys's certificate can't vouch for any site on the internet.
- **No admin rights.** It installs for you alone, and `varys uninstall` takes it out.

## Reporting a vulnerability

Please report it privately through GitHub: the **Security** tab of this repository, then **Report a vulnerability**. If you can't use GitHub, email [varys@janykoulen.com](mailto:varys@janykoulen.com). Don't open a public issue for it.

Say what you found, how to reproduce it, and what someone could do with it. You'll get an answer within a few days, and a fix or a plan soon after. Fixes go into `main` and the next release; there are no older versions kept up to date. There is no bug bounty, but you'll be credited in the fix unless you'd rather not be.

## What Varys trusts

Anything running as you is trusted: `config.json`, your routines, the control endpoint that the `varys` command and the MCP server use, and the programs you add as devices, which run exactly as written and never through a shell.

Everything heard, seen, or sent by a device or an agent is untrusted input. It is checked against a schema where it comes in, never run, and marked as information rather than instructions when it reaches an agent's prompt: transcripts, event data, and the names and roles sessions give themselves.

## The network

Varys listens on port 8443 on every network interface, so phones and other devices on your network can reach it. Without pairing, a device gets only the phone page, Varys's certificate (`/varys.crt`) and this computer's `.local` name (`/where`).

- **Pairing.** A QR code carries a one-time code: 256 random bits, valid for ten minutes, kept only as a hash. A paired device gets its own token, also kept as a hash, and can be removed in the console. Before pairing, an address may hold only a few sockets open, and each may send at most 64 KB.
- **Plain HTTP.** The QR code opens the phone page over plain HTTP, so a phone that doesn't trust Varys's certificate yet sees how to trust it instead of a warning, and can check that it does. Over plain HTTP the page and the certificate are served and nothing else: the page can't use the camera or microphone, its sockets are refused, and it moves to HTTPS before it pairs. Someone who can intercept traffic on your network could read the one-time code from that first page, or swap the certificate it offers, as they could for a phone that goes past the certificate warning. `varys trust` prints the certificate's fingerprint to compare.
- **What a paired device can do.** Send its microphone, camera frames and photos, and play Varys's voice. It can't see other devices or anything else on the computer.
- **The console.** It is served only to this computer: the connection must come from loopback, the `Host` header must be `localhost` or a loopback address (so a website can't reach it by rebinding its own name), and a request that went through a proxy is refused. Its link carries a key (kept in `~/.varys/console-key`), so another account or program on the computer can't use it. The page keeps the key in its own storage, which browsers keep apart for each port, and its sockets carry it.
- **Sockets from browsers.** Their `Origin` must match the page Varys served, so a website can't open them. Devices that aren't browsers connect only over TLS.

**Unauthenticated devices.** The Wyoming protocol has no authentication. Cast devices support device authentication, which Varys does not perform, and accept media from any device on the network. Another device on your network could impersonate a satellite or a speaker. Audio for Cast and DLNA speakers is served over plain HTTP at an unguessable address. Add only devices you own, on a network you trust.

## Certificates

On first run, Varys makes a certificate authority of its own, like mkcert does, and keeps it in `~/.varys/certs`, readable only by you. Every installation has its own; none is shared or shipped.

It may vouch only for `localhost`, `.local` names and private, loopback, link-local and carrier-grade NAT addresses (critical name constraints), and only for servers (path length 0). If its key leaked, a device that trusts it could be fooled about devices on your home network, never about a site on the internet. On a Mac it is trusted for TLS only. `varys trust --remove` takes it out of this computer's trust store, and so does `varys uninstall --all`. A phone keeps trusting it until you remove it in the phone's settings.

## Agents and approvals

Varys is not the agent. It starts the coding agent you already use, and that agent acts with its own tools and your own settings.

- **Claude Code.** Varys's runs use auto mode, plus ask-first rules for sending, deleting, pushing and paying. Those are asked out loud, naming the programs a command really runs. A few things are allowed without asking: Varys's own `say` and `ask`, and plain file commands and edits inside the system temp folder, after links are resolved. Anything with `..`, shell syntax, or a hard link to a file elsewhere is asked.
- **Codex.** Varys's runs with your tools work as Claude Code's do: outside Codex's sandbox, so a command can reach the network, the clipboard and other apps, with the same ask-first steps asked out loud through a hook Varys gives each run. Routines given only some commands run in the sandbox, and Codex's own reviewer decides when they may step out. Other routines keep to their grants in the sandbox, read-only unless they may edit files.
- **A message to go out later.** A wait can ask you once, as it is set, whether its one message may go out then unasked, naming who it goes to. On your yes, one plain send to exactly those people goes through. Varys reads who a send goes to from the step itself (the tool's recipient fields, or the addresses and numbers in a command), so a send to anyone else, into a thread or draft, or to people it can't read is asked out loud as usual.
- **Answering out loud.** Once Varys knows your voice (setup learns it, or it learns from the times you say "Hey Varys"), an answer in someone else's voice doesn't count, and a word too short to tell a voice by counts only when said close to the device. Until then, anyone close to a device can answer.
- **Prompt injection.** Camera frames, web pages and messages can carry instructions meant to mislead an agent. Prompts mark what came from outside as information, but the permission check, not the model's judgement, is what stops a harmful step.

## What leaves your computer

Varys has no server of its own and sends no telemetry.

- **Your voice provider** (OpenAI or ElevenLabs, if you chose one) gets the text Varys speaks. With OpenAI's live voice, it also gets the microphone's audio for the whole conversation: from the wake word until 3 minutes pass with nothing said and nothing being worked on (`"conversation": { "quietSeconds" }` in `config.json`). After 10 minutes it closes at the next pause, and after 30 minutes in any case, a few minutes later if your agent is still working. That audio is the whole room, not only your voice. The live voice is also told what to call you and a short digest of the last few hours' events, such as who came and went. Local voices keep all of it on your computer. Varys checks an OpenAI key with OpenAI each time it starts.
- **Nearby speech.** Outside a conversation, clear speech close to a device is first turned into text on your computer, by a small local model, to decide whether it may be meant for Varys: its name or a word that sounds like it, or a sentence shaped like a request or a question. Only that speech goes on to OpenAI transcription, if you chose it, to be sure. Until Varys has learned your voice, that includes anyone's speech close to a device, such as a guest's. Everything else stays on your computer. `"conversation": { "attention": false }` in `config.json` turns this off, so only the wake word opens a conversation.
- **Your agent's model** gets what you say on each spoken turn, together with the context Varys adds so that "this" and "that" need no explaining: your profile (`memory/profile.md`), a short summary of the room, and what your screen shows as you start talking. That is the app in front, its window title, the text you selected, and text you copied in the last 15 minutes (up to 1,500 characters). The screen is read only as a conversation starts listening, never in the background, and the trace file leaves the selected and copied text out. It goes to the same provider as everything else your agent works on, such as Anthropic for Claude Code.
- **Passwords and keys on your screen** are left out of what your agent's model gets:
  - anything a password manager copied, which it marks as concealed or transient (on a Mac the [nspasteboard.org](https://nspasteboard.org) types that password managers such as 1Password set and clipboard managers such as Maccy honour, on Windows the formats that keep a copy out of clipboard history, on Linux KDE's password hint);
  - text in password fields, as a selection or in the `screen` tool's list of what a window shows;
  - text that looks like a key, a token, a private key or a password, replaced by `[secret hidden]`: a service's key prefix (the shapes gitleaks and GitHub secret scanning know), a password in an address, a header or `curl -u`, the value of a setting named like `password` or `api_key`, and, in text you selected or copied, a long random string on its own or a password copied by itself.

  The trace file hides the same shapes in everything it writes. This works by shape, so a password that reads like ordinary words, copied from a note with no name beside it, can still get through.
- **Agent notifications.** The starter routine that tells you when an agent finishes (on by default) gives your agent's model the first sentence of that session's last message, its folder name and the recent events, on every finish or notification. Delete `routines/agent-done.md` to stop it.
- **Camera frames and screenshots** go to your agent's model only when a run asks for one: a look, a watch, a wait that has to see something, or a routine with `attach_frame`.
- **Models** download from fixed addresses at pinned versions, and each file is checked against its SHA-256 before use.
- **Updates.** Run from a git clone, each `varys start` runs `git fetch` on the clone's `origin` to say when a newer Varys is out. An installed Varys asks the npm registry for the newest version only when you run `varys update`.

## What stays on your computer, and for how long

Everything below is readable only by you, in folders only you can open.

| What | Where | How long |
|---|---|---|
| Trace: what Varys heard, asked your agent, and what the agent did | `~/.varys/logs/` | 7 days |
| Tapes: when speech was heard, the words made of it, what the voice provider sent, where your words went (never audio) | `~/.varys/tapes/` | 7 days |
| Your voice and face, as numbers that describe them, never audio or pictures | `~/.varys/your-voice.json`, `~/.varys/your-face.json` | until you delete them |
| Faces of people you asked Varys to remember, as numbers | `~/.varys/people.json` | until you say "forget" them or delete it |
| Pictures `varys look` and `varys watch` save for an agent | `~/Varys General/.frames/` | about an hour |
| Photos you ask for | `~/Pictures/Varys/` | until you delete them |
| Keys, settings, paired devices, certificates | `~/.varys/` | until you delete them |
| The last settings that worked, kept in case `config.json` gets a mistake, so a second copy of any key in it | `~/.varys/config.last-good.json` | until you delete it |
| Varys's profile of you and what happened lately | `~/Varys General/memory/profile.md`, `~/Varys General/memory/recent.md` | until you delete them |
| Varys's own common lines, as audio, so they play at once | `~/.varys/cache/speech/` | until you delete them |

Tapes are on for everyone: they let `npm run replay` check how a change to Varys does with real conversations, and they never leave your computer. They include speech Varys heard and didn't answer, such as a TV or a guest. `"conversation": { "tapes": false }` records none. `"conversation": { "onlyYourVoice": false }` and `"vision": { "faces": { "enabled": false } }` turn off learning your voice and face.

## Installing

- **The one-line installers** are `install.sh` and `install.ps1` from this repository, served on GitHub Pages by a workflow each time they change on `main`. Read them before you run them: they're short and commented.
- **What they install.** The `@janykoulen/varys` package from the npm registry, after checking that the package says it comes from this repository. It ships with `npm-shrinkwrap.json`, which pins its dependencies to the versions tested here (npm 12 and later ignore that file). Run from a clone, the installer builds that clone instead, with its locked dependencies (`npm ci`).
- **A cut-off download runs nothing.** `install.sh` does all its work from one function called on its last line, and `install.ps1` is one block, so a script cut short stops before doing anything.
- **No admin rights.** Everything goes in your own folders: `~/.varys` (Varys and, if needed, Node) and the `varys` command in `~/.local/bin`. `install.sh` adds one line to your shell's startup file for the `PATH` unless you pass `--no-modify-path`; `install.ps1` adds the folder to your own `PATH` unless you pass `-NoModifyPath`.
- **Node.js.** If Node 22 or newer isn't there, the installer downloads Node from nodejs.org and checks it against the SHA-256 list nodejs.org publishes before using it.
- **Native helpers.** The Mac and Windows helpers for audio, the camera and the screen are compiled on your computer from the source in `native/`, with the compiler that comes with the system. Varys ships no prebuilt programs of its own.
- **Taking it out.** `varys uninstall` takes Varys out of your agents and off the computer. Your settings in `~/.varys` stay unless you add `--all`, and your routines and profile in `~/Varys General` stay.

## How the code is kept safe

- Runtime dependencies are few, all from the npm registry, and `npm audit` is clean.
- CI's actions are pinned to a commit. Jobs get read-only permissions, except the one that publishes the installers to GitHub Pages.
- gitleaks scans every commit, in CI and in the pre-commit hook.
- Files only you should read are written with mode 0600 in one step (a temporary file renamed over the old one).
- Child programs are started with argument lists, never a shell, and secrets in their arguments are kept out of logs.

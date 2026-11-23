# Security

Varys listens to a microphone, watches cameras and hands what you say to a coding agent that can act on your computer. This page says what it trusts, what it keeps, what leaves your computer, and how to report a problem.

## Reporting a vulnerability

Please report it privately through GitHub: the **Security** tab of this repository, then **Report a vulnerability**. Don't open a public issue for it.

Say what you found, how to reproduce it, and what someone could do with it. You'll get an answer within a few days, and a fix or a plan soon after. Fixes go into `main` and the next release; there are no older versions kept up to date. There is no bug bounty, but you'll be credited in the fix unless you'd rather not be.

## What Varys trusts

Anything running as you is trusted: `config.json`, your routines, the control endpoint that the `varys` command and the MCP server use, and the programs you add as devices, which run exactly as written and never through a shell.

Everything heard, seen, or sent by a device or an agent is untrusted input. It is checked against a schema where it comes in, never run, and marked as information rather than instructions when it reaches an agent's prompt: transcripts, event data, and the names and roles sessions give themselves.

## The network

Varys listens on port 8443 on every network interface, so phones and other devices on your network can reach it. Without pairing, a device gets only the phone page, Varys's certificate (`/varys.crt`) and this computer's `.local` name (`/where`).

- **Pairing.** A QR code carries a one-time code: 256 random bits, valid for ten minutes, kept only as a hash. A paired device gets its own token, also kept as a hash, and can be removed in the console. Before pairing, an address may hold only a few sockets open, and each may send at most 64 KB.
- **What a paired device can do.** Send its microphone, camera frames and photos, and play Varys's voice. It can't see other devices or anything else on the computer.
- **The console.** It is served only to this computer: the connection must come from loopback, the `Host` header must be `localhost` or a loopback address (so a website can't reach it by rebinding its own name), and a request that went through a proxy is refused. Its link carries a key (kept in `~/.varys/console-key`), so another account or program on the computer can't use it. The page keeps the key in its own storage, which browsers keep apart for each port, and its sockets carry it.
- **Sockets from browsers.** Their `Origin` must match the page Varys served, so a website can't open them. Devices that aren't browsers connect only over TLS.

**Devices with no authentication of their own.** Wyoming satellites and Cast speakers have none by the design of those protocols. Someone else on your network could pose as one, or send a Cast speaker something to play. Add only the ones you own, on a network you trust.

## Certificates

On first run, Varys makes a certificate authority of its own, like mkcert does, and keeps it in `~/.varys/certs`, readable only by you. Every installation has its own; none is shared or shipped.

It may vouch only for `localhost`, `.local` names and private, loopback, link-local and carrier-grade NAT addresses (critical name constraints), and only for servers (path length 0). If its key leaked, a device that trusts it could be fooled about devices on your home network, never about a site on the internet. On a Mac it is trusted for TLS only. `varys trust --remove` takes it out of this computer's trust store.

## Agents and approvals

Varys is not the agent. It starts the coding agent you already use, and that agent acts with its own tools and your own settings.

- **Claude Code.** Varys's runs use auto mode, plus ask-first rules for sending, deleting, pushing and paying. Those are asked out loud, naming the programs a command really runs. A few things are allowed without asking: Varys's own `say` and `ask`, and plain file commands and edits inside the system temp folder, after links are resolved. Anything with `..`, shell syntax, or a hard link to a file elsewhere is asked.
- **Codex.** Varys runs Codex with your own Codex sandbox setting and doesn't stop it to ask: Codex has no way to ask out loud. Varys works on top of your harness and doesn't override how you set it up, so if your Codex config gives full access, a spoken request runs with full access. Routines that weren't given your tools run read-only.
- **Answering out loud.** Once Varys knows your voice (setup learns it, or it learns from the times you say "Hey Varys"), an answer in someone else's voice doesn't count, and a word too short to tell a voice by counts only when said close to the device. Until then, anyone close to a device can answer.
- **Prompt injection.** Camera frames, web pages and messages can carry instructions meant to mislead an agent. Prompts mark what came from outside as information, but the permission check, not the model's judgement, is what stops a harmful step.

## What leaves your computer

Varys has no server of its own and sends no telemetry.

- **Your voice provider** (OpenAI or ElevenLabs, if you chose one) gets the audio of a conversation and the text Varys speaks. Local voices keep it all on your computer.
- **Nearby speech.** Outside a conversation, clear speech close to a device is first turned into text on your computer, by a small local model, to decide whether it may be meant for Varys: its name, a request or a question. Only that speech goes on to OpenAI transcription, if you chose it, to be sure. Everything else stays on your computer. `"conversation": { "attention": false }` in `config.json` turns this off, so only the wake word opens a conversation.
- **Your agent's model** gets a camera frame when a run looks at a camera.
- **Models** download from fixed addresses at pinned versions, and each file is checked against its SHA-256 before use.

## What stays on your computer, and for how long

Everything below is readable only by you, in folders only you can open.

| What | Where | How long |
|---|---|---|
| Trace: what Varys heard, asked your agent, and what the agent did | `~/.varys/logs/` | 7 days |
| Tapes: when speech was heard, the words made of it, what the voice provider sent, where your words went (never audio) | `~/.varys/tapes/` | 7 days |
| Your voice and face, as numbers that describe them, never audio or pictures | `~/.varys/your-voice.json`, `~/.varys/your-face.json` | until you delete them |
| Photos you ask for | `~/Pictures/Varys/` | until you delete them |
| Keys, settings, paired devices, certificates | `~/.varys/` | until you delete them |

Tapes are on for everyone: they let `npm run replay` check how a change to Varys does with real conversations, and they never leave your computer. They include speech Varys heard and didn't answer, such as a TV or a guest. `"conversation": { "tapes": false }` records none. `"conversation": { "onlyYourVoice": false }` and `"vision": { "faces": { "enabled": false } }` turn off learning your voice and face.

## Installing

`install.sh` does all its work from one function called on its last line, so a download cut short runs nothing. It needs no admin password. If Node 22 or newer isn't there, it downloads Node and checks it against the SHA-256 list nodejs.org publishes. It writes to `~/.varys` and `~/.local/bin`, and adds one line to your shell's startup file for the `PATH` unless you pass `--no-modify-path`. `varys uninstall` takes it out again.

The Mac and Windows audio helpers are compiled on your computer from the source in `native/`, with the compiler that comes with the system. Varys ships no prebuilt programs of its own.

## How the code is kept safe

- Runtime dependencies are few, all from the npm registry, and `npm audit` is clean.
- CI's actions are pinned to a commit, with read-only permissions.
- gitleaks scans every commit, in CI and in the pre-commit hook.
- Files only you should read are written with mode 0600 in one step (a temporary file renamed over the old one).
- Child programs are started with argument lists, never a shell, and secrets in their arguments are kept out of logs.

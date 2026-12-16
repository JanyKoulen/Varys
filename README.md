![Varys: your agent comes alive.](.github/assets/banner.png)

# Varys

**Your agent comes alive.**

Varys is a new way to use the AI agent you already have. Not in a terminal, not in a chat window, not in a desktop app, but out loud, in your home, on everything you own.

Talk to your agent from anywhere in the room. Ask Varys "What's this paper about? Open it." Say to Varys "Tell my session to rerun the tests." Say to Varys "Use the TV as your speaker." Hold a sticky note that says "send hello to my sister" up to a camera connected to Varys, and say to Varys "Look at this note and do it." Your agent reads your handwriting, asks before it sends, and sends it, with the apps and accounts it already has.

Set things off without saying a word. Clap, show your face or walk into the room, and Varys does what you told it that means. Your playlist when you come in. Your show when you walk into the living room. A hello to your mom when you walk in wearing the red shirt.

It doesn't start like a phone call. Say "Hey Varys" whenever you want. Start it once and it stays on all day, runs on the AI plan you already pay for, and listens and watches on your own machine.

Works with Claude Code, Codex and others. Open source.

[Install](#install) · [Guide](docs/guide.md) · [Security](SECURITY.md)

<!-- Clip: one real, unedited moment. A sticky note held up to the camera, "look at this note and do it", Varys asks before sending, the message goes. -->

## Install

macOS and Linux:

```sh
curl -fsSL https://janykoulen.github.io/Varys/install.sh | sh
```

Windows, in PowerShell:

```powershell
irm https://janykoulen.github.io/Varys/install.ps1 | iex
```

Setup takes a few minutes and talks you through it. Then say "Hey Varys". Run `varys` for the Varys view, a live terminal screen of what it hears, sees and does. You need Claude Code or Codex signed in, which come with a Claude or ChatGPT plan.

Or let your agent do it. Paste this into Claude Code or Codex:

```
Install Varys from https://github.com/JanyKoulen/Varys and set it up with me.
```

It does most of the work. You click a few Mac prompts and read a few sentences so Varys learns your voice.

The installer is [a short script](install.sh) that installs Varys for you alone, with no admin password. `varys update` gets the latest version, and `varys uninstall` takes it out.

## Your computer, by voice

Anything you can do on your computer, your agent can do when you say it to Varys. No hands needed.

**Open things.** Say "open Spotify and put on my focus playlist." When Varys tells you a session is done, say "open that chat in Claude for me," and the window comes up.

**Ask about what you're looking at.** Highlight a line and ask Varys what it means. It knows what's on your screen, so there's nothing to copy or paste.

**Go down a rabbit hole.** A post on X mentions a new paper. Ask Varys "what is this paper about?" Then tell it "open it on arXiv," and talk it through, as deep as your agent can go.

**Talk to your other sessions.** Say "tell my session to rerun the tests. The latest PR is in, see if CI passes." Found something that affects your code? Say "send this to my session to investigate."

**Teach it a shortcut.** In a quiz game, tell Varys "when I say now, read the question on screen and copy the answer to my clipboard." Next time you play, Varys asks "same as yesterday?"

It isn't only clicking. Your agent runs commands, reads and writes files, and does everything your harness can already do. And while you're looking at a session, Varys stays quiet about it.

## Beyond the screen

The microphones, cameras and speakers are there so your agent can react to what happens around you, and act on it. Walk in and your playlist starts. The doorbell rings, and your agent looks at the door camera and tells you who it is. A new email comes in and Varys tells you: "Answer it, say I'll be there Thursday." It sends when you say OK. Ask for your show and your agent casts it to the TV. Varys notices and speaks. Your agent, with the tools it already has, does the rest.

## How it works

Varys is a program on your computer, not an agent. It gives the agents you already use a microphone, a camera, a speaker and your screen, and they do the thinking. It works with them in two ways.

**It runs your main agent.** Claude Code or Codex, in the background, signed in on your plan. You talk, that agent does the work, and Varys speaks the answer. It also works your screen: on a Mac it presses buttons by name through the accessibility interface screen readers use, not by guessing from screenshots.

**Your other sessions plug in.** The sessions you run on this computer in Claude Code, Codex, OpenCode, Gemini CLI or Cursor show up in Varys, so it can tell you when one finishes or needs a yes. Because Varys is an MCP server, the agent in any of those sessions can also use it to talk to you, ask you something or look through a camera. [How agents use Varys](docs/agents.md) lists every tool.

```mermaid
flowchart TB
    you(("You"))
    varys["<b>Varys</b><br/>microphones, cameras, speakers, your screen"]
    agent["<b>Main agent</b><br/>Claude Code or Codex<br/>does what you ask"]
    sessions["<b>Your other sessions</b><br/>Claude Code, Codex, OpenCode,<br/>Gemini CLI, Cursor"]
    you <-- "you talk, it speaks" --> varys
    varys <-- "your words, the answer" --> agent
    varys <-- "MCP: talk to you, ask, look" --> sessions
```

**It notices.** Small models on your computer pick out the wake word, your voice, people, faces you've taught it, 80 everyday objects, and sounds like a clap, a doorbell or a smoke alarm.

**It answers** out loud, from the speaker in the room you're in.

**It keeps your rules.** Press N in the Varys view, or just say it: "Every time I walk into the office, check my email and Slack and tell me what's new." That becomes a routine, a plain text file you can read and change. If your agent can't reach something, it asks you to connect it, or uses the screen the way you would.

**It asks first.** Before Varys's own tasks send, delete, push or pay, it asks out loud and waits for your yes. In your other sessions, their own permission settings decide.

## It connects to what you own

A computer alone is enough: its microphone, speakers, camera and screen, and the Bluetooth headphones it uses.

Add a phone by pressing P in the Varys view and scanning the code with it. No app. Trust Varys's certificate once (`varys trust` shows how), and from then on it joins whenever it's on the same Wi-Fi. An old phone on the kitchen shelf gives the kitchen a camera, a microphone and a speaker.

Google, Nest and Chromecast speakers, Sonos and DLNA TVs are found on your Wi-Fi by themselves. Cameras indoors or at the front door join by their address or through Home Assistant. Wyoming voice satellites become more rooms.

Anything not on that list can join too, through a small adapter in any language ([the device protocol](docs/devices.md)) that your agent can write with you. Any program that records or plays sound becomes a microphone or speaker with one line of config, and anything that can call a URL can send Varys an event and a picture.

For the voice, OpenAI's is the smoothest. ElevenLabs works too, or free voices that run on your computer.

## Privacy and cost

While Varys waits, it uses none of your plan and no tokens. Hearing "Hey Varys", learning your face and voice, and noticing who walks in all happen on your computer. Nothing goes to your agent or to OpenAI until you talk to Varys or one of your rules needs it.

Once Varys knows your voice, other people talking nearby don't get its attention, and only your yes counts. Anyone who says "Hey Varys" can still ask it something, and it can get a voice wrong. A spoken yes covers only the one step Varys just read out to you, and you can turn spoken approvals off and answer at the keyboard instead.

The certificate your phone trusts can only vouch for addresses on your home network, never for a website.

Varys has no account, no cloud service and no telemetry. It never records audio or video. Pictures it takes stay on your computer, and go to your agent only when what you asked needs them. It keeps a week of text transcripts on your computer so you can look back. With OpenAI's voice, a conversation's audio goes to OpenAI while it's open. Requests work in many languages, while "Hey Varys", "stop" and "yes" are English.

`varys stop` turns it off. [SECURITY.md](SECURITY.md) has the details.

## Where it stands

Varys is well tested on macOS with Claude Code running it. That's the best experience today, and how I use it 7 to 8 hours a day. I've been building it since October 2026. Codex, Windows and Linux work and have had limited testing. OpenCode, Gemini CLI and Cursor are untested. Speakers, TVs and cameras on the network vary from home to home.

Try it with whatever agent and devices you have. If something doesn't work, [open an issue](https://github.com/JanyKoulen/Varys/issues).

## What's next

The next months are about homes I don't have: more devices, more agents as new ones appear, and the rough edges people find. After that, the same idea goes further: an agent that can see, hear and speak in a room is the start of one that's useful to everyone, not only the people at a keyboard.

Built solo by Jany Koulen. MIT licensed.

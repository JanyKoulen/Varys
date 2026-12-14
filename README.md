# Varys

**The eyes, ears and voice for your AI agents.**

Varys connects the agent you already use, like Claude Code or Codex, to your home. It hears you through every microphone, sees through your cameras and your screen, and talks back through the speaker closest to you. Your agent does the thinking and the work. Varys is its senses and its voice.

## A day with Varys

- You walk in. Varys knows it's you, and your agent tells you what happened while you were out.
- From the couch: "Hey Varys, how's the refactor going?" The session at your desk answers out loud.
- Claude wants to push a branch. Varys asks you in the kitchen, and you say yes.
- The doorbell rings. Your agent looks at the door camera: "It's a delivery."
- "Tell me when Anna gets here, and text her the door is open." Nothing runs until Varys sees her face.
- "Scroll down. Open that one. Summarize this." Your agent works your screen while you lean back.
- You do a task once while Varys watches, then say "do this every Monday". It's a routine now.

## Not one device. Your whole home.

Varys isn't a gadget you buy. It uses what you already have, all at the same time:

- your computer's microphone, speakers, webcam and screen
- phones and tablets, from the browser, no app
- Google Home, Nest and Chromecast speakers and TVs, found on your network by itself
- cameras indoors or outdoors, network or USB
- voice satellites, small boards, and Home Assistant's doorbells and sensors
- anything else, through a small adapter in any language

Group them into places, like the desk, the kitchen and the garage. Varys's voice follows you from room to room, and a speaker the family shares, like the TV, is only used when you ask.

## Open, all the way

Use any agent: Claude Code and Codex get everything, OpenCode, Gemini CLI and Cursor get Varys's tools, and any agent that speaks MCP can join. Use any voice: free ones that run on your computer, OpenAI's or ElevenLabs'. Use any device, any brand.

Nothing in Varys decides what it's for. You set it up by talking to your agent ("help me set up Varys"), and you teach it routines in plain words. Varys hands your agent what it senses and lets it decide.

## How it works

```
 microphones ──┐                          ┌── Claude Code
 cameras ──────┤                          ├── Codex
 phones ───────┼──▶  Varys  ◀── MCP ───▶  ├── OpenCode, Gemini CLI, Cursor
 speakers ◀────┤   senses + voice         └── any agent or command
 your screen ◀─┘
```

Small models on your computer listen and watch all the time: the wake word, your voice, people and 80 everyday things, the faces you taught it, and sounds like a doorbell or a smoke alarm. When something matters, Varys hands it to your agent as words, a picture or an event.

When you talk, your agent decides where your words go: it answers, passes them to one of your open sessions, or starts a task. The answer is spoken sentence by sentence as it's written. Your agent reaches back through Varys's tools, like `say`, `ask`, `look`, `when`, `now` and `screen`.

## What stays on your computer

| | |
|---|---|
| **Always on your computer** | Wake word, people and things on camera, faces, your voice, everyday sounds |
| **Your choice** | Hearing: on your computer, or OpenAI. Speaking: on your computer, OpenAI or ElevenLabs |
| **Your agent's provider** | What your agent works on, including pictures it looks at, on your own Claude or ChatGPT plan or API key |
| **Nowhere else** | Varys has no server and collects nothing |

When you talk to Varys, it shares your screen and recently copied text with your agent: the app in front, the text you selected and what you copied lately, so "summarize this" just works. Passwords, keys and tokens are left out. [SECURITY.md](SECURITY.md#what-leaves-your-computer) has the details.

## Install

```sh
git clone https://github.com/JanyKoulen/Varys.git && cd Varys
npm install && npm run build
npx varys
```

You need Node.js 22 or newer and Claude Code or Codex, signed in. The first run sets everything up in a few minutes, by asking you a few questions.

On Windows, you need no Node.js: download the repository as a zip, unpack it and double-click `install.cmd`. It brings its own Node.js, adds the `varys` command and starts setup.

Then:

```sh
varys            # see what Varys hears and sees, and your sessions
varys pair       # add a phone or another device
varys doctor     # checks everything and says how to fix it
```

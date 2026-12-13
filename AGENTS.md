# Working on Varys

Varys gives a coding agent eyes, ears and a voice. It hears the microphone ("Hey Varys"), watches the camera and speaks, and hands what the user wants to the agent the user already runs (Claude Code, Codex, any command). Varys is not the agent: the agent does the work with its own tools, and Varys is the senses and the voice around it.

This file is the map for anyone changing the code, person or agent. It changes rarely: what is here should stay true for months.

## Commands

```sh
npm install        # in a cloud container: ONNXRUNTIME_NODE_INSTALL=skip npm ci
npm run check      # lint (Biome), typecheck (node and browser code), all tests: run before every PR
npm run build      # dist/, and the phone and console pages
npx vitest run test/voice        # one folder's tests
npm run test:real  # the voice on the real models (~810 MB once, a few minutes): before a voice library or model update
npm run replay     # plays tapes of real conversations (~/.varys/tapes, only on the user's computer)
npm run coverage
```

Node 22 or newer, TypeScript as ES modules: relative imports end in `.js`. Biome formats and lints; `npm run format` fixes what it can.

## Code map

`src/` has one folder per job. Each folder sits in a layer and imports only from its own folder and lower layers, never sideways or up. `test/architecture.test.ts` holds the table and fails `npm run check` on a wrong import, and Biome's `noImportCycles` fails any import cycle. A new folder needs a line in that table.

From the bottom up:

| Layer | Folder | What it does |
|---|---|---|
| 1 | `core` | The words every part shares: events (`events.ts`), the interfaces Varys plugs parts in through (`providers.ts`: microphones, cameras, speech, agents), the event bus, paths, private files, the trace file, model downloads, small helpers. Imports nothing else. |
| 2 | `sensors` | Devices: the hub every device attaches to (`hub.ts`), the computer's own microphone, speaker and webcam, whether the user is looking at a chat on its screen (`screen.ts`), paired phones and boards, Cast speakers, Wyoming satellites, and the devices config.json adds, one kind per file (`network-camera.ts`, `program-device.ts` for any program; listed in `device-kinds.ts`, the contract in `device-kind.ts`). `sensors/page` is the phone's browser page. |
| 2 | `memory` | Varys's own files: the user's profile, recent events, the shelf of sessions and tasks, the day's session. |
| 3 | `voice` | Between sound and words: wake word, hearing, speech-to-text, text-to-speech, the live voice. `src/voice/README.md` maps its files. |
| 3 | `vision` | Between frames and meaning: person, face and object detection, presence, a light coming on, key frames and repeated movement. The detector, and the decoding of frames watches and waits compare (`pictures.ts`), run in worker threads so they never hold up the voice. |
| 3 | `agents` | Running coding agents: one kind per file (`claude-code.ts`, `codex.ts`, `command.ts` for any command; listed in `kinds.ts`), how each is started (`*-args.ts`) and read (`*-output.ts`), sessions, and the rules every run is told. |
| 3 | `console` | The console page's protocol and page (`console/page`). |
| 4 | `server` | The HTTPS and WebSocket server phones and the console connect to: pairing, certificates, audio calls (WebRTC), places (which device hears, sees and speaks where). `start.ts` wires it up. |
| 4 | `chats` | The user's own agent sessions, known from their hooks and from each agent's own list of open sessions (`census.ts`): the registry, passing words to them (`switchboard.ts`), permission asks out loud (`approve.ts`). |
| 4 | `routines` | The user's routines (`routine.ts` reads a routine file): loading, matching events, schedules, running them. |
| 5 | `conversation` | Talking with the user: when a conversation opens and closes, whose turn it is, where the words go (`conversation-router.ts`), what is said meanwhile. Start at `live-voice.ts`. |
| 6 | `senses` | What agents ask of Varys's senses: `now` (`moment.ts`), `look`/`watch` (`observation.ts`), `when` (`watches.ts`), `learn` (`lessons.ts`). |
| 6 | `recording` | Tapes of real conversations, replayed in the tests. |
| 7 | `control` | The local endpoint the command line and the MCP server reach a running Varys through (`control-protocol.ts` is the contract). |
| 8 | `setup` | The user's installation: `config.ts` (config.json's schema), setup, doctor, hooks, keys, models. |
| 9 | `app` | The running Varys of `varys start`: `start.ts` wires every part together, `app.ts` runs them. Read `start.ts` to see how it all connects. |
| 10 | `mcp` | Varys's MCP server, the tools agents call (`tools.ts`). |
| 11 | `cli` | The command line: one file per command in `cli/commands/`, the terminal view in `cli/view/`, the setup wizard in `cli/wizard/`. `cli/main.ts` is the entry point. |
| - | `opencode` | Varys's plugin, loaded by OpenCode in its own process. It imports nothing from the rest of Varys. |

Outside `src/`: `plugin/` is the Claude Code plugin (the `varys` skill, `bin/varys`), `adapters/` holds the adapters Varys ships, plug-ins that bring a device in over the device protocol and import nothing from `src/` (the only code that may name an app or brand), `native/` holds the Mac and Windows audio helpers and the Mac camera helper, `docs/` describes the device protocol (with an example device in `docs/examples/`) and other agents, `scripts/` builds pages, replays tapes, measures the sound tagger and checks commits for secrets and stray notes, `lint/` holds Biome's extra rules, `packaging/` and `install.sh` are the Homebrew formula and the one-line install, and `test/` mirrors `src/` (`test/sim` runs whole scenes with everything outside the process faked).

## How the parts work together

- **The user speaks.** A microphone (the computer's, a phone's, a satellite's) streams into `sensors/hub.ts`. The wake word (`voice/wake-word.ts`), or clear close speech (`voice/hearing.ts`), opens a conversation on that device (`conversation/live-voice.ts`, then `conversation.ts`). The live voice writes the words down, `conversation/conversation-router.ts` sends them to one of the user's open sessions (`chats/switchboard.ts`) or to an agent task (`agents/voice-delegate.ts`), and the answer is spoken as it is written (`app/speaking.ts`, `voice/speech.ts`) on the place's speaker (`server/places.ts`).
- **Something happens.** Cameras (`vision/monitor.ts`), sounds (`voice/sounds.ts`), schedules (`routines/schedule.ts`) and agents (`varys emit`) publish events on the bus (`core/event-bus.ts`). Each routine whose `on:` matches runs its agent (`routines/runner.ts`), and what the agent replies is said out loud.
- **An agent asks Varys.** It calls an MCP tool (`mcp/tools.ts`) or a `varys` command (`cli/commands/`). Both reach the running Varys through the control endpoint (`control/`), and `app/app.ts` answers: say, ask, look, when, and the rest.
- **The user's own sessions report in.** Their hooks run `varys notify` and `varys approve` (`setup/hooks.ts` installs them). `chats/agent-registry.ts` keeps what each session is doing, so Varys can say what one answered or ask its permission question out loud (`chats/approve.ts`).

## Rules that hold everywhere

- The core stays small: listen, watch, speak. Uses (morning briefings, a doorbell, an app) live in routines and skills that users write, never in code. No rule in the code names a particular app, site or spoken command for one.
- Anything a sense hears or sees, or an agent or device sends, is untrusted input: parse it with the zod schemas at the edge (`core/events.ts`, the `protocol.ts` files) and never run it.
- Files only the user should read are written with `writePrivateFile` (`core/files.ts`). Runtime data lives in `~/.varys` and `~/Varys General`, never in the repository.
- To add a voice, a transcription, an agent or a kind of device: one file of its own, listed once in the `providers.ts`, `kinds.ts` or `device-kinds.ts` beside it. Nothing else changes.
- Pages (`src/*/page`) run in a browser: `tsconfig.pages.json` gives them no Node types, so they import only other pages and browser-safe files such as the `protocol.ts` they speak.
- Errors: `errorMessage` and `errorCode` (`core/unknown.ts`) read a caught error; `isRecord` checks unknown JSON.
- Values that may be missing are passed on as they are. Where a property must be absent rather than undefined (an object spread over defaults, a process's environment), `...defined({ folder, note })` (`core/defined.ts`) leaves out the undefined ones.
- Everything Varys says, and every message a user reads, is short, plain and conversational.

## Words agents read

Agents learn Varys only from these, so a change to a tool means a change here too:

- `src/mcp/tools.ts`: each tool's description says what it does and when to use it, and its result or error says what to do next. Agents that read nothing else use the tools from these alone.
- `src/mcp/server.ts` (`sessionInstructions`): a map of the tools, under the 2 KB Claude Code keeps. Agents that find tools by search learn from it that Varys has them.
- `src/cli/commands/notify.ts` (`varysNote`): told to a session that starts while Varys runs.
- `plugin/skills/varys/`: `SKILL.md` stays a short overview; details go in `references/`, one link away.
- `src/agents/`: what Varys's own runs are told (`about-varys.ts`, `conversation-prompt.ts`, `run-rules.ts`).

Say when, not only what; name no app; anything spoken is one or two plain sentences without markdown or code.

## Pull requests

Small, one change each, with plain change notes: what was wrong, what changed, what the user notices. `npm run check` passes before a merge. Plans and notes stay out of the repository.

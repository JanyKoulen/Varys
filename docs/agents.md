# How an agent works with Varys

Varys gives an agent ears, eyes and a voice. `varys setup` connects Claude Code and Codex, gives Gemini CLI and Cursor Varys's tools, skill and hooks, and gives OpenCode its tools, skill and a plugin, when they are installed; any other agent can be plugged in by hand, in up to three ways, from least to most:

1. **It uses Varys's tools.** The agent talks out loud, looks through the camera and waits for things to happen. Any agent that can use an MCP server can do this.
2. **It tells Varys about its sessions.** Varys then lists them, says when one finishes, and passes on what the user says to it.
3. **Varys starts it.** Spoken requests and routines run it, from a line in `config.json`.

## 1. Use Varys's tools

`varys mcp` is an MCP server on stdio. Add it to the agent the way it adds any MCP server, named `varys`, with the command `varys` and the argument `mcp` (after `npm link` or a global install; otherwise `node` with the path of Varys's `dist/cli/main.js` and `mcp`). While Varys runs, the agent gets:

| Tool | What it does |
|---|---|
| `say` | Says a short line out loud |
| `ask` | Asks a question out loud and returns the spoken answer |
| `look` | Returns the current frame from one of Varys's cameras; with `spoke`, the frame from when the user last spoke (kept a minute); with `sharp`, a full-quality still that isn't saved; with `photo`, takes a full-quality photo, saves it in `~/Pictures/Varys` and returns its path |
| `now` | What Varys senses now: who is in view, what the microphone hears, the last minute (or up to an hour back with `minutes`), and the user's other agent sessions |
| `use` | Picks the speaker, microphone or camera Varys uses |
| `screen` | Acts on this computer's screen: scrolls, switches apps, presses things by their words, presses keys and types |
| `watch` | Watches a place, or the screen, for a while, then returns what happened and the frames that differ most |
| `when` | Waits for something Varys can sense, such as `doorbell` or `person_entered`, with no tokens used while waiting, then says a line, messages the session or runs what it was left to do (`action`) |
| `learn` | Learns the user's voice or face, or the face of someone they name |
| `checkin` | Gives this session a short spoken name and role |
| `emit` | Sends an event that routines can run on |

Each tool's description says when to use it, so an agent that reads only the tool list uses them well. A session that starts while Varys runs is also told how to reach the user out loud (the SessionStart hook's `additionalContext`), and the MCP server's `instructions` map the tools for agents that find tools by searching. The `varys` skill (in `plugin/skills/varys`, which `varys setup` copies to `~/.agents/skills` for agents that read skills from there) covers routines, setup and what Varys can sense, in files the agent reads only when a request needs them.

If the agent gives up on a tool call after a set time, pass it as `varys mcp --tool-timeout <seconds>`: `watch` then stops in time to answer, and says so. `varys setup` does this for Codex and gives Varys's server 11 minutes there (`tool_timeout_sec` in `~/.codex/config.toml`), so a ten-minute watch runs in full.

That is all an agent needs to use Varys. To have Varys start no agent of its own, so that only your sessions use it, set:

```json
"agent": { "default": "none" }
```

or run `varys setup --agent none`. Varys still listens, watches and speaks. What you say that no session or command takes goes to the session you have open: your chat in the project you named, else the session you last talked to through Varys, or the latest one that takes messages. Routines run only when their `agent:` line names an agent.

## 2. Tell Varys about sessions

Run `varys notify --source <id>` from the agent's hooks, with a JSON payload on stdin (or as the last argument). `<id>` is the agent's id, e.g. `aider`; Varys says the agent's name when it talks about the session. These fields are read:

| Field | Meaning |
|---|---|
| `hook_event_name` | `SessionStart`, `UserPromptSubmit`, `Stop` (a turn ended), `Notification` or `SessionEnd` |
| `session_id` | The session's id |
| `cwd` | Its folder, which names it ("my-app") |
| `prompt` | With `UserPromptSubmit`: what the user asked |
| `last_assistant_message` | With `Stop`: its last message, said out loud when it answers something the user said through Varys (unless the session already told them itself with `say`), or when the user doesn't see it on screen: its app isn't in front, or they aren't facing the computer's camera (without one, the keyboard and mouse were still for a minute) |
| `message` | With `Notification`: one line on what it needs |
| `stop_hook_active` | With Claude Code's `Stop`: whether the turn went on because a Stop hook handed it back |

When a Claude Code turn the user started at the screen ends and they didn't see it end, `varys notify` answers the Stop hook with a note (`additionalContext`) that hands the turn back once: the session then tells the user itself with `say`, asks with `ask`, or ends quietly when it can wait. Varys reads the start of its last message only for agents it can't hand a turn back to, or when the turn never comes back.

Gemini CLI's and Cursor's hooks call `varys notify` as they are (`varys setup` adds them to `~/.gemini/settings.json` and `~/.cursor/hooks.json`; Cursor also runs Claude Code's hooks, so it gets its own only when those aren't there): their own events and fields (Gemini CLI's `BeforeAgent` and `AfterAgent`; Cursor's `sessionStart`, `beforeSubmitPrompt`, `afterAgentResponse`, `stop` and `sessionEnd`, with `conversation_id` and `workspace_roots`) are read as the ones above.

OpenCode has no command hooks, so `varys setup` puts a plugin in `~/.config/opencode/plugins/varys.js` that loads Varys's own (`dist/opencode/plugin.js`). It tells `varys notify --source opencode` about each session in the words above, adds what Varys says at a session's start to its system prompt, gives each session an inbox (below), and asks "Allow?" out loud through `varys approve` when a session asks to allow a step, as Claude Code's PermissionRequest hook does: a yes or no answers OpenCode's prompt, no clear answer leaves it on screen, and an answer on screen stops the question. Subagents' sessions are left out. It adds Varys's tools with `opencode mcp add`; `varys hooks remove` takes the plugin away, and the tools stay in OpenCode's config until you remove `varys` under `mcp` there.

For example, at the end of a turn:

```
echo '{"hook_event_name":"Stop","session_id":"s-1","cwd":"/home/sam/my-app","last_assistant_message":"The tests pass."}' | varys notify --source aider
```

`varys agents` lists the sessions Varys knows. Varys can pass the user's words only to sessions that have an inbox for them, which today are Claude Code's and OpenCode's. OpenCode's plugin opens a Unix socket for each session and names it to `varys notify` in `VARYS_INBOX`; Varys writes one JSON line to it, `{"type":"user","message":{"role":"user","content":"…"}}`, as it does to Claude Code's, and the plugin passes the words to the session as the user's next message, with the agent and model the user last chose.

## 3. Let Varys start it

Add the agent under `agent.custom` in `~/.varys/config.json`, by an id of your choosing (lowercase letters, digits and dashes), and make it the default if you like:

```json
"agent": {
  "default": "aider",
  "custom": {
    "aider": {
      "label": "Aider",
      "command": "aider",
      "args": ["--yes-always", "--message", "{prompt}"]
    }
  }
}
```

| Key | Default | Meaning |
|---|---|---|
| `command` | required | The program, found on PATH, or a full path |
| `args` | `[]` | Its arguments. `{prompt}` stands for the request; without it, the request goes to stdin |
| `label` | the id | Its name, shown and said |
| `resumeArgs` | none | Arguments for a follow-up in the same session instead of `args`, with `{session}` for its id |
| `sessionPattern` | none | A regular expression whose first group is the session id in what it prints; needed with `resumeArgs` |
| `checkArgs` | `["--version"]` | Arguments that check it is installed and signed in: it is ready when they exit with 0 |

For each request, Varys runs the command in its own folder (`~/Varys General`), or in a project's folder for a request about that project, with the request and a note on how to answer, and says the last paragraph the command prints. A command can instead print `{"ok": true, "spoken": "…"}` as its last line. Such an agent runs with its own settings, so Varys can't limit it to particular tools: routines for it take `tools: [user]`, which is what spoken requests use. A routine names it with `agent: aider`. `varys doctor` checks that the default agent is ready.

## Adding an agent to Varys itself

Claude Code and Codex are each one file in `src/agents/` that fits the contract in `src/agents/kind.ts`: how to start a run, how to continue one, how to pass words to an open session, how to reopen a session in a terminal, which of these it supports, and how to recognise its process. An agent with more to offer than the command line gives, such as streaming its progress or taking messages in an open session, is added the same way and listed in `src/agents/kinds.ts`.

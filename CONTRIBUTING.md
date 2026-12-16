# Contributing to Varys

Thanks for helping. Varys gives a coding agent eyes, ears and a voice: it hears the microphone, watches the camera and speaks, and hands what you want to the agent you already run. This page says how to set up, how to check your change, and what a good pull request looks like. [AGENTS.md](AGENTS.md) is the map of the code; read it before a change bigger than a few lines.

## Before you start

- **Found a bug?** [Open an issue](https://github.com/JanyKoulen/Varys/issues/new/choose) with the output of `varys doctor`. It asks for what we need.
- **Found a security problem?** Don't open an issue. [SECURITY.md](SECURITY.md) says how to report it privately.
- **A fix or an idea?** For now, Varys is maintained by Jany Koulen alone, so pull requests aren't merged yet. That changes soon, and help will be very welcome then. Until then, an issue is the best way to help: say what's wrong or what you'd like, and if you've already fixed it, a diff or a link to your fork in the issue is great. For anything that doesn't fit an issue, write to [varys@janykoulen.com](mailto:varys@janykoulen.com).

The core stays small: listen, watch, speak. What Varys is used for (a morning briefing, a doorbell, a workout) belongs in a routine or a skill, not in the code. A pull request that adds a rule for one particular app, site or spoken command won't be merged, but the same idea as an example routine is welcome.

## Set up

You need Node.js 22 or newer, git, and [gitleaks](https://github.com/gitleaks/gitleaks#installing) on your `PATH` (the pre-commit hook uses it).

```sh
git clone https://github.com/JanyKoulen/Varys.git
cd Varys
npm install
npm run build
```

On Linux with Node 22, `ONNXRUNTIME_NODE_INSTALL=skip npm install` skips about 240 MB of GPU libraries that Varys doesn't use (npm 11, which comes with Node 24, skips them already).

`npm install` also sets up two git hooks with lefthook: before each commit, gitleaks scans what you staged for secrets and Biome checks it; on each commit, the message check below runs.

To run your build, use `npx varys` inside the folder, or `npm link` once to have `varys` everywhere. Your build reads and writes the same `~/.varys` and `~/Varys General` as an installed Varys, and `varys setup` points Claude Code and Codex at the copy you ran it from. To try something without touching your own setup, give the build folders of its own and leave your agents alone:

```sh
export VARYS_HOME=/tmp/varys-dev VARYS_GENERAL=/tmp/varys-dev-general
npx varys setup --local --skip-register
```

## Check your change

```sh
npm run check                  # lint, typecheck and every test: run it before every pull request
npx vitest run test/voice      # one folder's tests
npm run test:real              # the voice on the real models (~810 MB once, a few minutes)
npm run format                 # fix what Biome can fix by itself
npm run check:secrets          # scan the whole history for secrets
```

CI runs the same checks on Linux, macOS and Windows for every pull request, and a pull request is merged only once they pass.

Tests live in `test/`, which mirrors `src/`. They never use a real microphone, camera, speaker, agent or network service: fakes such as those in `test/fakes.ts` stand in for them, and `test/sim` plays whole scenes with everything outside the process faked. A bug fix comes with a test that fails without it.

Fakes pass whatever a model or its library does, so `test/real` runs Varys's own voice code on the real models: Kokoro speaks sentences in four voices, and the wake word, Parakeet, the speech detector, the sound tagger and the voice check must hear them as they do today. Run `npm run test:real` before a change to a voice library, a model or the voice code lands; CI runs it on such pull requests and once a week.

`test/architecture.test.ts` checks that each folder in `src/` imports only from its own layer and the ones below it. If it fails, the import is in the wrong place; the table in [AGENTS.md](AGENTS.md) says where things go.

If you change something your own conversations with Varys go through, `npm run replay` plays the tapes Varys recorded on your computer (in `~/.varys/tapes`, never shared) against your build, so you can hear whether it does better or worse.

## Code

[AGENTS.md](AGENTS.md) has the rules that hold everywhere. The ones that come up most:

- Anything heard, seen, or sent by a device or an agent is untrusted. Parse it with a zod schema where it comes in, and never run it.
- A new voice, transcription, agent or kind of device is one file of its own, listed once in the `providers.ts`, `kinds.ts` or `device-kinds.ts` beside it.
- Files only the user should read are written with `writePrivateFile`. Nothing Varys keeps at runtime goes into the repository.
- Anything Varys says, and every message a user reads, is short, plain and conversational. If it's spoken, one or two sentences, no markdown.
- If you change one of Varys's MCP tools, also change the words agents learn it from (the list under "Words agents read" in AGENTS.md).

## Commits and pull requests

- **One change per pull request**, as small as it can be. A refactor and a fix are two pull requests.
- **The title says what changes**, as a plain sentence in the imperative, the way the user would notice it: "Skip the person check on a still, empty room", not "fix: presence bug". Pull requests are squashed, so the title becomes the commit on `main`.
- **The description says** what was wrong, what changed, and what someone using Varys will notice. The template has these three parts. Plain change notes only: plans and discussion belong in the issue.
- **Commit messages** follow the same style. The commit-msg hook (`scripts/check-message.mjs`) refuses links to private chats and notes about how the work was organised; CI checks a maintainer's pull request title, description and commits the same way. On anyone else's it checks only the title: a maintainer writes the squashed commit, so lines your tools add to your commits or description don't fail it. If you used Claude Code, that's fine, and its `Co-Authored-By` line and footer may stay: the rest of the message just describes the change.
- **Keep your branch up to date** with `main` by merging or rebasing, whichever you prefer.

## License

Varys is [MIT licensed](LICENSE). By contributing, you agree that your contribution is released under the same license.

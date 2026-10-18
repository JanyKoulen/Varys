# Varys

Varys gives the coding agent you already use (Claude Code first, Codex next) eyes, ears and a voice.

It watches for events from your camera and microphone, such as you walking in or saying "Hey Varys", and hands them to your agent. The agent does the actual work with its own tools and your own subscription. Varys speaks the results back to you.

Varys runs on your computer (macOS, Linux and Windows). A phone on the same Wi-Fi can be added as an extra camera, microphone and speaker.

## Privacy

Varys has no server of its own and collects nothing. Wake word detection, speech-to-text and person detection run on your computer. Some features send data to a provider you choose: a voice conversation goes to your voice provider, and a routine that asks your agent to look at a camera frame sends that frame to your agent's model. Keys and settings stay on your machine.

## Status

Work in progress. Nothing is usable yet.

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

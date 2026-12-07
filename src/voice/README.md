# src/voice

Varys's ears and voice: everything between the microphone and words, and between words and the speaker. What the words mean, and who answers them, is `src/conversation`'s job.

## Hearing

| File | What it does |
|---|---|
| `wake-word.ts` | "Hey Varys" on this computer (sherpa-onnx keyword spotter) |
| `hearing.ts` | close speech vs. a TV or music, and whose voice it is, per microphone |
| `your-voice.ts` | learns the user's voice (TitaNet speaker embeddings) |
| `speech-detector.ts` | where speech starts and ends (Silero VAD) |
| `turn-model.ts` | whether the user is done talking or only pausing, from how they sound (Pipecat's Smart Turn), with its features in `log-mel.ts` |
| `answer-capture.ts` | hears the answer to a question an agent asked out loud |
| `nearby-words.ts` | hears speech outside a conversation on this computer first, so only what may be for Varys reaches a cloud transcription |
| `speech-to-text/` | transcriptions, one file per provider, listed in `providers.ts` |
| `live-conversation/` | the live voice that listens in a conversation (OpenAI GPT-Live) |
| `sounds.ts` | everyday sounds such as a doorbell (CED audio tagger); `sound-eval.ts` measures it on recordings |
| `phrases.ts`, `wake-phrase.ts` | the words Varys listens for, in transcripts |

## Speaking

| File | What it does |
|---|---|
| `speech.ts` | says text as it is written, sentence by sentence (`sentences.ts`) |
| `speech-pace.ts` | how fast the voice makes speech, so a reply starts once it won't break partway |
| `text-to-speech/` | voices, one file per provider, listed in `providers.ts`; `cache.ts` keeps short sentences said often |
| `chime.ts` | the tones Varys plays instead of words |

## Underneath

| File | What it does |
|---|---|
| `config.ts`, `config-values.ts`, `provider.ts` | the "voice" section of config.json and how a provider is picked. To add a voice or a transcription, write it in a file of its own and list it in that kind's `providers.ts`. |
| `model-catalog.ts` | the local models; `src/core/model-store.ts` downloads them |
| `openai-http.ts` | requests to OpenAI, with time limits (`src/core/http.ts`) |
| `sherpa.ts`, `shared-engine.ts` | the native sherpa-onnx engines, loaded on first use |
| `audio.ts`, `audio-pacer.ts`, `async-queue.ts`, `mic-diagnostics.ts`, `secret.ts` | small helpers |

// Varys's ears and voice: everything between the microphone and words, and between words and
// the speaker. What the words mean, and who answers them, is src/conversation's job.
//
// Hearing
//   wake-word.ts         "Hey Varys" on this computer (sherpa-onnx keyword spotter)
//   hearing.ts           close speech vs. a TV or music, and whose voice it is, per microphone
//   your-voice.ts        learns the user's voice (TitaNet speaker embeddings)
//   speech-detector.ts   where speech starts and ends (Silero VAD)
//   answer-capture.ts    hears the answer to a question an agent asked out loud
//   speech-to-text/      transcriptions, one file per provider, listed in providers.ts
//   live-conversation/   the live voice that listens in a conversation (OpenAI GPT-Live)
//   sounds.ts            everyday sounds such as a doorbell (CED audio tagger); sound-eval.ts
//                        measures it on recordings
//   phrases.ts, wake-phrase.ts   the words Varys listens for, in transcripts
//
// Speaking
//   speech.ts            says text as it is written, sentence by sentence (sentences.ts)
//   text-to-speech/      voices, one file per provider, listed in providers.ts; cache.ts keeps
//                        short sentences said often
//   chime.ts             the tones Varys plays instead of words
//
// Underneath
//   config.ts, config-values.ts, provider.ts   the "voice" section of config.json and how a
//                        provider is picked; to add a voice or a transcription, write it in a
//                        file of its own and list it in that kind's providers.ts
//   model-catalog.ts     the local models; src/core/model-store.ts downloads them
//   openai-http.ts       requests to OpenAI, with time limits (src/core/http.ts)
//   sherpa.ts, shared-engine.ts   the native sherpa-onnx engines, loaded on first use
//   audio.ts, audio-pacer.ts, async-queue.ts, mic-diagnostics.ts, secret.ts   small helpers

export {
  type InstallOptions,
  installModel,
  isModelInstalled,
  ModelInstallError,
  type ModelSpec,
} from "../core/model-store.js";
export type { SpeakingSignal } from "./answer-capture.js";
export {
  loadVoiceConfig,
  parseVoiceConfig,
  type SpokenLanguage,
  spokenLanguage,
  type VoiceConfig,
  VoiceConfigError,
  type VoiceSettings,
} from "./config.js";
export {
  createLiveConversation,
  type LiveConversationDependencies,
} from "./live-conversation/index.js";
export type {
  OpenAILiveConversation,
  OpenAILiveSession,
  TranscriptUpdate,
} from "./live-conversation/openai.js";
export {
  keywordSpotterModel,
  kokoroModel,
  parakeetModel,
  soundTaggerModel,
  speakerModel,
  speechDetectorModel,
} from "./model-catalog.js";
export { OpenAIRequestError } from "./openai-http.js";
export {
  createSoundWatcher,
  loadSoundTagger,
  type SoundTagger,
  type SoundWatcher,
} from "./sounds.js";
export { createSpeechToText, type SpeechToTextDependencies } from "./speech-to-text/index.js";
export { createTextToSpeech, type TextToSpeechDependencies } from "./text-to-speech/index.js";
export {
  createWakeWord,
  type LocalWakeWord,
  type WakeWordDependencies,
  type WakeWordOptions,
} from "./wake-word.js";

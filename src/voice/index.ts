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
export {
  type InstallOptions,
  installModel,
  isModelInstalled,
  ModelInstallError,
  type ModelSpec,
} from "./model-store.js";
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

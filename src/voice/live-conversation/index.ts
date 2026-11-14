import type { VoiceConfig } from "../config.js";
import { VoiceConfigError } from "../config-values.js";
import {
  type ConnectLiveSocket,
  createOpenAILiveConversation,
  type OpenAILiveConversation,
} from "./openai.js";

export interface LiveConversationDependencies {
  connect?: ConnectLiveSocket;
  onError?: (message: string) => void;
  closeTimeoutMs?: number;
  now?: () => number;
}

export function createLiveConversation(
  config: VoiceConfig,
  dependencies: LiveConversationDependencies = {},
): OpenAILiveConversation {
  if (config.openaiApiKey === undefined) {
    throw new VoiceConfigError(
      'Live conversation uses OpenAI GPT-Live and needs an API key. Set "openai.apiKey" in ' +
        "~/.varys/config.json or the OPENAI_API_KEY environment variable.",
    );
  }
  return createOpenAILiveConversation({
    ...config.settings.liveConversation.openai,
    apiKey: config.openaiApiKey,
    ...dependencies,
  });
}

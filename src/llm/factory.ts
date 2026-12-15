import type { AppConfig } from "../config/env.js";
import { LlmClient } from "./client.js";
import { GroqProvider } from "./providers/groq.js";
import { OpenRouterProvider } from "./providers/openrouter.js";
import type { LlmProvider } from "./types.js";

export type LlmSetup = {
  llm: LlmClient;
  primary: LlmProvider;
  fallback?: LlmProvider;
  /** true si no hay OPENROUTER_API_KEY y Groq quedo como unico modelo (sin vision). */
  groqOnly: boolean;
};

/**
 * Arma el cliente de LLM a partir de la configuracion:
 * - Con OPENROUTER_API_KEY: OpenRouter (OPENROUTER_MODEL) principal y Groq de respaldo.
 * - Sin ella: Groq solo. El bot sigue respondiendo, pero no ve imagenes.
 */
export function createLlmClient(
  config: Pick<AppConfig, "openRouterApiKey" | "openRouterModel" | "groqApiKey" | "groqModel">,
): LlmSetup {
  const groq = new GroqProvider({ apiKey: config.groqApiKey, model: config.groqModel });

  if (!config.openRouterApiKey) {
    return { llm: new LlmClient({ primary: groq }), primary: groq, groqOnly: true };
  }

  const openRouter = new OpenRouterProvider({
    apiKey: config.openRouterApiKey,
    model: config.openRouterModel,
  });
  return { llm: new LlmClient({ primary: openRouter, fallback: groq }), primary: openRouter, fallback: groq, groqOnly: false };
}

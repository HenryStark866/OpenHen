import { LlmMessage, LlmProvider, LlmResult, LlmUnavailableError } from "./types.js";

type LlmClientOptions = {
  primary: LlmProvider;
  fallback?: LlmProvider;
};

export class LlmClient {
  private readonly primary: LlmProvider;
  private readonly fallback?: LlmProvider;

  constructor(options: LlmClientOptions) {
    this.primary = options.primary;
    this.fallback = options.fallback;
  }

  /**
   * Usa el proveedor principal. Si falla por algo pasajero (tiempo agotado,
   * red, 5xx, 402 o 429) pasa al respaldo. Una clave rechazada u otro error 4xx
   * se propaga de inmediato con su mensaje.
   */
  async generate(messages: LlmMessage[]): Promise<LlmResult> {
    try {
      return await this.primary.generate(messages);
    } catch (error) {
      if (!(error instanceof LlmUnavailableError) || !this.fallback) {
        throw error;
      }
      return this.fallback.generate(messages);
    }
  }
}

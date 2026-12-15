import { CHAT_TIMEOUT_MS, ensureOk, fetchWithTimeout, readJson } from "../http.js";
import { LlmMessage, LlmProvider, LlmResult } from "../types.js";

type GroqProviderOptions = {
  apiKey: string;
  model: string;
  timeoutMs?: number;
};

export class GroqProvider implements LlmProvider {
  public readonly name = "groq";
  private readonly apiKey: string;
  private readonly model: string;
  private readonly timeoutMs: number;

  constructor(options: GroqProviderOptions) {
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.timeoutMs = options.timeoutMs ?? CHAT_TIMEOUT_MS;
  }

  async generate(messages: LlmMessage[]): Promise<LlmResult> {
    // Los modelos de texto de Groq no ven imagenes y su API rechaza campos
    // desconocidos: se manda solo role y content, y se avisa de la imagen.
    const mappedMessages = messages.map((m) => ({
      role: m.role,
      content:
        m.images && m.images.length > 0
          ? `${m.content}\n\n[El usuario adjunto ${m.images.length} imagen(es) que este modelo no puede ver.]`
          : m.content,
    }));

    const response = await fetchWithTimeout(
      "Groq",
      "https://api.groq.com/openai/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          temperature: 0.2,
          messages: mappedMessages,
        }),
      },
      this.timeoutMs,
    );
    await ensureOk("Groq", "GROQ_API_KEY", response);

    const data = await readJson<{ choices?: Array<{ message?: { content?: string } }> }>("Groq", response);

    const text = data.choices?.[0]?.message?.content?.trim();
    if (!text) {
      throw new Error("Groq no devolvio contenido.");
    }

    return {
      text,
      provider: this.name,
      model: this.model,
    };
  }
}

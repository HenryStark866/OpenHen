import { CHAT_TIMEOUT_MS, ensureOk, fetchWithTimeout, readJson } from "../http.js";
import { LlmMessage, LlmProvider, LlmResult } from "../types.js";

type OpenRouterProviderOptions = {
  apiKey: string;
  model: string;
  timeoutMs?: number;
};

export class OpenRouterProvider implements LlmProvider {
  public readonly name = "openrouter";
  private readonly apiKey: string;
  private readonly model: string;
  private readonly timeoutMs: number;

  constructor(options: OpenRouterProviderOptions) {
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.timeoutMs = options.timeoutMs ?? CHAT_TIMEOUT_MS;
  }

  async generate(messages: LlmMessage[]): Promise<LlmResult> {
    const mappedMessages = messages.map((m) => {
      if (!m.images || m.images.length === 0) {
        return { role: m.role, content: m.content };
      }
      
      const contentParts: any[] = [{ type: "text", text: m.content }];
      for (const imgBase64 of m.images) {
        contentParts.push({
          type: "image_url",
          image_url: {
            url: `data:image/jpeg;base64,${imgBase64}`,
          },
        });
      }
      return { role: m.role, content: contentParts };
    });

    const response = await fetchWithTimeout(
      "OpenRouter",
      "https://openrouter.ai/api/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
          "HTTP-Referer": "https://github.com/OpenHen", // Optional but good practice for OpenRouter
          "X-Title": "OpenHen Bot",
        },
        body: JSON.stringify({
          model: this.model,
          temperature: 0.2,
          messages: mappedMessages,
        }),
      },
      this.timeoutMs,
    );
    await ensureOk("OpenRouter", "OPENROUTER_API_KEY", response);

    const data = await readJson<{ choices?: Array<{ message?: { content?: string } }> }>("OpenRouter", response);

    const text = data.choices?.[0]?.message?.content?.trim();
    if (!text) {
      throw new Error("OpenRouter no devolvio contenido.");
    }

    return {
      text,
      provider: this.name,
      model: this.model,
    };
  }
}

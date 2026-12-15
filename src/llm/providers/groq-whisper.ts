import { promises as fs } from "node:fs";
import { AUDIO_TIMEOUT_MS, ensureOk, fetchWithTimeout, readJson } from "../http.js";

type GroqWhisperOptions = {
  apiKey: string;
  /** Modelo de transcripcion (GROQ_WHISPER_MODEL). */
  model?: string;
  timeoutMs?: number;
};

export const DEFAULT_WHISPER_MODEL = "whisper-large-v3";

export class GroqWhisper {
  private readonly apiKey: string;
  readonly model: string;
  private readonly timeoutMs: number;

  constructor(options: GroqWhisperOptions) {
    this.apiKey = options.apiKey;
    this.model = options.model?.trim() || DEFAULT_WHISPER_MODEL;
    this.timeoutMs = options.timeoutMs ?? AUDIO_TIMEOUT_MS;
  }

  async transcribe(filePath: string): Promise<string> {
    const fileBuffer = await fs.readFile(filePath);
    const formData = new FormData();
    formData.append("file", new Blob([fileBuffer]), "audio.ogg");
    formData.append("model", this.model);
    formData.append("response_format", "json");
    formData.append("language", "es");

    const response = await fetchWithTimeout(
      "Groq Whisper",
      "https://api.groq.com/openai/v1/audio/transcriptions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: formData,
      },
      this.timeoutMs,
    );
    await ensureOk("Groq Whisper", "GROQ_API_KEY", response);

    const data = await readJson<{ text?: string }>("Groq Whisper", response);
    return data.text ?? "";
  }
}

import { promises as fs } from "node:fs";
import { AUDIO_TIMEOUT_MS, ensureOk, fetchWithTimeout } from "../http.js";

type ElevenLabsOptions = {
  apiKey: string;
  voiceId: string;
  timeoutMs?: number;
};

export class ElevenLabs {
  private readonly apiKey: string;
  private readonly voiceId: string;
  private readonly timeoutMs: number;

  constructor(options: ElevenLabsOptions) {
    this.apiKey = options.apiKey;
    this.voiceId = options.voiceId || "pNInz6ovhhqcGnl71OMo"; // Adam (Elegant, Deep)
    this.timeoutMs = options.timeoutMs ?? AUDIO_TIMEOUT_MS;
  }

  async synthesize(text: string, outputPath: string): Promise<void> {
    const response = await fetchWithTimeout(
      "ElevenLabs",
      `https://api.elevenlabs.io/v1/text-to-speech/${this.voiceId}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "xi-api-key": this.apiKey,
        },
        body: JSON.stringify({
          text,
          model_id: "eleven_multilingual_v2",
          voice_settings: {
            stability: 0.5,
            similarity_boost: 0.75,
          },
        }),
      },
      this.timeoutMs,
    );
    await ensureOk("ElevenLabs", "ELEVENLABS_API_KEY", response);

    const buffer = Buffer.from(await response.arrayBuffer());
    await fs.writeFile(outputPath, buffer);
  }
}

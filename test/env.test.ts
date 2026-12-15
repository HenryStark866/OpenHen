import { beforeEach, describe, expect, it, vi } from "vitest";

// dotenv lee un .env local al importar env.ts; se anula para que la prueba
// dependa solo de las variables que define cada caso.
vi.mock("dotenv", () => ({ default: { config: () => ({ parsed: {} }) } }));

const { loadConfig } = await import("../src/config/env.js");

const VARIABLES = [
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_ALLOWED_USER_IDS",
  "GROQ_API_KEY",
  "GROQ_MODEL",
  "OPENROUTER_API_KEY",
  "OPENROUTER_MODEL",
  "FIREBASE_DATABASE_URL",
  "MAX_AGENT_ITERATIONS",
  "OPENHEN_UNSAFE_TOOLS",
  "AUDIO_ENABLED",
  "GROQ_WHISPER_MODEL",
  "ELEVENLABS_API_KEY",
  "ELEVENLABS_VOICE_ID",
];

function setMinimalEnv(): void {
  vi.stubEnv("TELEGRAM_BOT_TOKEN", "token-de-prueba");
  vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "12345");
  vi.stubEnv("GROQ_API_KEY", "groq-de-prueba");
  vi.stubEnv("FIREBASE_DATABASE_URL", "https://ejemplo.firebaseio.com");
}

beforeEach(() => {
  for (const name of VARIABLES) {
    vi.stubEnv(name, undefined);
  }
});

describe("loadConfig: variables requeridas", () => {
  it.each(["TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_USER_IDS", "GROQ_API_KEY", "FIREBASE_DATABASE_URL"])(
    "falla si falta %s",
    (name) => {
      setMinimalEnv();
      vi.stubEnv(name, undefined);
      expect(() => loadConfig()).toThrow(`Falta variable requerida: ${name}`);
    },
  );

  it("trata una variable con solo espacios como ausente", () => {
    setMinimalEnv();
    vi.stubEnv("GROQ_API_KEY", "   ");
    expect(() => loadConfig()).toThrow("Falta variable requerida: GROQ_API_KEY");
  });

  it("recorta espacios alrededor de los valores requeridos", () => {
    setMinimalEnv();
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "  token-con-espacios  ");
    expect(loadConfig().telegramBotToken).toBe("token-con-espacios");
  });
});

describe("loadConfig: TELEGRAM_ALLOWED_USER_IDS", () => {
  it("acepta varios IDs separados por coma, con espacios y comas sobrantes", () => {
    setMinimalEnv();
    vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", " 111, 222 ,,333, ");
    expect([...loadConfig().allowedUserIds]).toEqual([111, 222, 333]);
  });

  it("elimina IDs repetidos", () => {
    setMinimalEnv();
    vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "7,7,8");
    expect(loadConfig().allowedUserIds.size).toBe(2);
  });

  it.each(["abc", "12,abc", "1.5", "-4", "0", ",,,"])("rechaza el valor invalido %j", (raw) => {
    setMinimalEnv();
    vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", raw);
    expect(() => loadConfig()).toThrow(/TELEGRAM_ALLOWED_USER_IDS/);
  });
});

describe("loadConfig: valores por defecto", () => {
  it("usa los valores por defecto cuando solo hay variables requeridas", () => {
    setMinimalEnv();
    const config = loadConfig();
    expect(config.groqModel).toBe("llama-3.3-70b-versatile");
    expect(config.openRouterApiKey).toBeUndefined();
    expect(config.openRouterModel).toBe("google/gemini-2.0-flash-001");
    expect(config).not.toHaveProperty("dbPath");
    expect(config.maxAgentIterations).toBe(6);
    expect(config.unsafeTools).toBe(false);
    expect(config.audioEnabled).toBe(true);
    expect(config.groqWhisperModel).toBe("whisper-large-v3");
    expect(config.elevenlabsApiKey).toBe("");
    expect(config.elevenlabsVoiceId).toBeTruthy();
  });

  it("respeta los valores opcionales definidos", () => {
    setMinimalEnv();
    vi.stubEnv("GROQ_MODEL", "otro-modelo");
    vi.stubEnv("OPENROUTER_API_KEY", "or-de-prueba");
    vi.stubEnv("OPENROUTER_MODEL", "modelo-or");
    vi.stubEnv("AUDIO_ENABLED", "false");
    vi.stubEnv("GROQ_WHISPER_MODEL", " whisper-large-v3-turbo ");
    const config = loadConfig();
    expect(config.groqWhisperModel).toBe("whisper-large-v3-turbo");
    expect(config.groqModel).toBe("otro-modelo");
    expect(config.openRouterApiKey).toBe("or-de-prueba");
    expect(config.openRouterModel).toBe("modelo-or");
    expect(config.audioEnabled).toBe(false);
  });

  it("OPENROUTER_API_KEY es opcional y OPENROUTER_MODEL vacio usa el modelo por defecto", () => {
    setMinimalEnv();
    vi.stubEnv("OPENROUTER_MODEL", "   ");
    const config = loadConfig();
    expect(config.openRouterApiKey).toBeUndefined();
    expect(config.openRouterModel).toBe("google/gemini-2.0-flash-001");
  });

  it("solo activa las herramientas inseguras con el texto exacto true", () => {
    setMinimalEnv();
    vi.stubEnv("OPENHEN_UNSAFE_TOOLS", " TRUE ");
    expect(loadConfig().unsafeTools).toBe(true);
    vi.stubEnv("OPENHEN_UNSAFE_TOOLS", "1");
    expect(loadConfig().unsafeTools).toBe(false);
    vi.stubEnv("OPENHEN_UNSAFE_TOOLS", "yes");
    expect(loadConfig().unsafeTools).toBe(false);
  });
});

describe("loadConfig: MAX_AGENT_ITERATIONS", () => {
  it.each([
    ["1", 1],
    ["12", 12],
    ["8", 8],
  ])("acepta %s dentro del rango 1-12", (raw, expected) => {
    setMinimalEnv();
    vi.stubEnv("MAX_AGENT_ITERATIONS", raw);
    expect(loadConfig().maxAgentIterations).toBe(expected);
  });

  it.each(["0", "13", "100", "-3", "2.5", "abc", ""])("vuelve a 6 con el valor fuera de rango %j", (raw) => {
    setMinimalEnv();
    vi.stubEnv("MAX_AGENT_ITERATIONS", raw);
    expect(loadConfig().maxAgentIterations).toBe(6);
  });
});

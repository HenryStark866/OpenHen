import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentLoop, HISTORY_MAX_CHARS, HISTORY_MAX_CHARS_PER_MESSAGE, trimHistory } from "../src/agent/loop.js";
import { PatternAnalyzer } from "../src/learning/patternAnalyzer.js";
import { LlmClient } from "../src/llm/client.js";
import { createLlmClient } from "../src/llm/factory.js";
import { AUDIO_TIMEOUT_MS, CHAT_TIMEOUT_MS } from "../src/llm/http.js";
import { ElevenLabs } from "../src/llm/providers/elevenlabs.js";
import { GroqProvider } from "../src/llm/providers/groq.js";
import { GroqWhisper } from "../src/llm/providers/groq-whisper.js";
import { OpenRouterProvider } from "../src/llm/providers/openrouter.js";
import {
  LlmAuthError,
  LlmRateLimitError,
  LlmUnavailableError,
  type LlmMessage,
  type LlmProvider,
  type LlmResult,
} from "../src/llm/types.js";
import type { MemoryRepository } from "../src/memory/repository.js";

/** Proveedor falso: devuelve respuestas guionadas y guarda lo que recibio. */
class FakeProvider implements LlmProvider {
  readonly calls: LlmMessage[][] = [];
  constructor(
    readonly name: string,
    private readonly replies: Array<string | Error>,
    private readonly repeatLast = false,
  ) {}

  async generate(messages: LlmMessage[]): Promise<LlmResult> {
    this.calls.push(structuredClone(messages));
    const reply = this.repeatLast && this.replies.length === 1 ? this.replies[0] : this.replies.shift();
    if (reply === undefined) {
      throw new Error(`${this.name}: no quedan respuestas guionadas`);
    }
    if (reply instanceof Error) {
      throw reply;
    }
    return { text: reply, provider: this.name, model: "modelo-falso" };
  }
}

/** Memoria en RAM con la misma forma publica que MemoryRepository (sin Firebase). */
class FakeMemory {
  readonly messages: Array<{ userId: number; role: LlmMessage["role"]; content: string; images?: string[] }> = [];
  readonly notes = new Map<string, { key: string; value: string; updatedAt: number }>();

  async saveMessage(params: { userId: number; role: LlmMessage["role"]; content: string; images?: string[] }) {
    this.messages.push(params);
  }

  async getRecentMessages(userId: number, limit = 20): Promise<LlmMessage[]> {
    return this.messages
      .filter((m) => m.userId === userId)
      .slice(-limit)
      .map((m) => ({
        role: m.role === "tool" ? "user" : m.role,
        content: m.content,
        images: m.images && m.images.length > 0 ? m.images : undefined,
      }));
  }

  async upsertNote(userId: number, key: string, value: string) {
    this.notes.set(`${userId}:${key}`, { key, value, updatedAt: Date.now() });
  }

  async getNote(userId: number, key: string) {
    return this.notes.get(`${userId}:${key}`)?.value;
  }

  async listNotes(userId: number, limit = 20) {
    return [...this.notes.entries()]
      .filter(([k]) => k.startsWith(`${userId}:`))
      .slice(-limit)
      .map(([, n]) => ({ key: n.key, value: n.value, updatedAt: new Date(n.updatedAt).toISOString() }));
  }
}

const final = (message: string) => JSON.stringify({ type: "final", message });
const toolCall = (tool: string, args: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "tool_call", tool, arguments: args });

describe("LlmClient", () => {
  const messages: LlmMessage[] = [{ role: "user", content: "hola" }];

  it("usa el proveedor principal cuando responde", async () => {
    const primary = new FakeProvider("principal", ["respuesta"]);
    const fallback = new FakeProvider("respaldo", ["no deberia usarse"]);
    const result = await new LlmClient({ primary, fallback }).generate(messages);
    expect(result.provider).toBe("principal");
    expect(fallback.calls).toHaveLength(0);
  });

  it("pasa al respaldo solo cuando el principal llega al limite de uso", async () => {
    const primary = new FakeProvider("principal", [new LlmRateLimitError("429")]);
    const fallback = new FakeProvider("respaldo", ["desde respaldo"]);
    const result = await new LlmClient({ primary, fallback }).generate(messages);
    expect(result).toMatchObject({ provider: "respaldo", text: "desde respaldo" });
    expect(fallback.calls[0]).toEqual(messages);
  });

  it("pasa al respaldo con fallas pasajeras (tiempo agotado, red, 5xx)", async () => {
    const primary = new FakeProvider("principal", [new LlmUnavailableError("OpenRouter no respondio en 30 s.")]);
    const fallback = new FakeProvider("respaldo", ["desde respaldo"]);
    const result = await new LlmClient({ primary, fallback }).generate(messages);
    expect(result.provider).toBe("respaldo");
  });

  it("no usa el respaldo si la clave fue rechazada", async () => {
    const primary = new FakeProvider("principal", [new LlmAuthError("OpenRouter rechazo la clave (401).")]);
    const fallback = new FakeProvider("respaldo", ["x"]);
    await expect(new LlmClient({ primary, fallback }).generate(messages)).rejects.toBeInstanceOf(LlmAuthError);
    expect(fallback.calls).toHaveLength(0);
  });

  it("no usa el respaldo con otros errores", async () => {
    const primary = new FakeProvider("principal", [new Error("400")]);
    const fallback = new FakeProvider("respaldo", ["x"]);
    await expect(new LlmClient({ primary, fallback }).generate(messages)).rejects.toThrow("400");
    expect(fallback.calls).toHaveLength(0);
  });

  it("propaga el limite de uso si no hay respaldo", async () => {
    const primary = new FakeProvider("principal", [new LlmRateLimitError("429")]);
    await expect(new LlmClient({ primary }).generate(messages)).rejects.toBeInstanceOf(LlmRateLimitError);
  });
});

/** Respuesta de chat al estilo OpenAI. */
function chatResponse(text: string, status = 200): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content: text } }] }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Proveedores HTTP", () => {
  const messages: LlmMessage[] = [{ role: "user", content: "hola" }];

  function mockFetch(impl: (url: string, init: RequestInit) => Promise<Response>) {
    const fn = vi.fn(impl);
    vi.stubGlobal("fetch", fn);
    return fn;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("OpenRouter usa el modelo configurado y pone un tiempo limite a la llamada", async () => {
    const fetchMock = mockFetch(async () => chatResponse("ok"));
    const provider = new OpenRouterProvider({ apiKey: "k", model: "anthropic/modelo-x" });
    await expect(provider.generate(messages)).resolves.toMatchObject({ text: "ok", model: "anthropic/modelo-x" });
    const init = fetchMock.mock.calls[0]?.[1];
    expect(JSON.parse(String(init?.body)).model).toBe("anthropic/modelo-x");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("el tiempo limite por defecto es 30 s para chat y 60 s para audio", () => {
    expect(CHAT_TIMEOUT_MS).toBe(30_000);
    expect(AUDIO_TIMEOUT_MS).toBe(60_000);
  });

  it("un tiempo agotado se convierte en falla pasajera", async () => {
    mockFetch(async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    const provider = new OpenRouterProvider({ apiKey: "k", model: "m" });
    await expect(provider.generate(messages)).rejects.toThrow(LlmUnavailableError);
    await expect(provider.generate(messages)).rejects.toThrow("no respondio en 30 s");
  });

  it("corta de verdad una llamada que no responde", async () => {
    mockFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    );
    const provider = new GroqProvider({ apiKey: "k", model: "m", timeoutMs: 20 });
    await expect(provider.generate(messages)).rejects.toBeInstanceOf(LlmUnavailableError);
  });

  it("un error de red se convierte en falla pasajera", async () => {
    mockFetch(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(new GroqProvider({ apiKey: "k", model: "m" }).generate(messages)).rejects.toThrow(/error de red/);
  });

  it.each([500, 502, 503, 402, 408])("el estado %i se convierte en falla pasajera", async (status) => {
    mockFetch(async () => new Response("caido", { status }));
    await expect(new OpenRouterProvider({ apiKey: "k", model: "m" }).generate(messages)).rejects.toBeInstanceOf(
      LlmUnavailableError,
    );
  });

  it("429 sigue siendo limite de uso", async () => {
    mockFetch(async () => new Response("", { status: 429 }));
    await expect(new GroqProvider({ apiKey: "k", model: "m" }).generate(messages)).rejects.toBeInstanceOf(
      LlmRateLimitError,
    );
  });

  it.each([401, 403])("el estado %i falla rapido con un mensaje claro", async (status) => {
    mockFetch(async () => new Response("bad key", { status }));
    const error = await new OpenRouterProvider({ apiKey: "k", model: "m" }).generate(messages).catch((e) => e);
    expect(error).toBeInstanceOf(LlmAuthError);
    expect(error.message).toContain("Revisa OPENROUTER_API_KEY");
  });

  it("otros 4xx no son fallas pasajeras", async () => {
    mockFetch(async () => new Response("peticion mala", { status: 400 }));
    const error = await new GroqProvider({ apiKey: "k", model: "m" }).generate(messages).catch((e) => e);
    expect(error).not.toBeInstanceOf(LlmUnavailableError);
    expect(error.message).toContain("400");
  });

  it("de punta a punta: OpenRouter caido y Groq responde", async () => {
    mockFetch(async (url) => (url.includes("openrouter") ? new Response("", { status: 503 }) : chatResponse("desde groq")));
    const { llm } = createLlmClient({ openRouterApiKey: "k", openRouterModel: "m", groqApiKey: "g", groqModel: "llama" });
    await expect(llm.generate(messages)).resolves.toMatchObject({ provider: "groq", text: "desde groq" });
  });

  it("Groq no manda imagenes (su API no las acepta) pero avisa al modelo", async () => {
    const fetchMock = mockFetch(async () => chatResponse("ok"));
    await new GroqProvider({ apiKey: "k", model: "m" }).generate([{ role: "user", content: "mira", images: ["AAAA"] }]);
    const sent = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).messages;
    expect(sent[0]).not.toHaveProperty("images");
    expect(sent[0].content).toContain("1 imagen(es)");
    expect(JSON.stringify(sent)).not.toContain("AAAA");
  });

  it("Whisper usa el modelo configurado y un tiempo limite", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "openhen-audio-"));
    const audio = path.join(dir, "a.ogg");
    await writeFile(audio, "audio-falso");
    const fetchMock = mockFetch(async () => new Response(JSON.stringify({ text: "hola" }), { status: 200 }));
    const whisper = new GroqWhisper({ apiKey: "k", model: "whisper-large-v3-turbo" });
    await expect(whisper.transcribe(audio)).resolves.toBe("hola");
    const init = fetchMock.mock.calls[0]?.[1];
    expect((init?.body as FormData).get("model")).toBe("whisper-large-v3-turbo");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(new GroqWhisper({ apiKey: "k" }).model).toBe("whisper-large-v3");
    await rm(dir, { recursive: true, force: true });
  });

  it("ElevenLabs tambien tiene tiempo limite", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "openhen-tts-"));
    const fetchMock = mockFetch(async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
    await new ElevenLabs({ apiKey: "k", voiceId: "v" }).synthesize("hola", path.join(dir, "r.mp3"));
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
    await rm(dir, { recursive: true, force: true });
  });
});

describe("createLlmClient", () => {
  const base = { openRouterModel: "google/gemini-2.0-flash-001", groqApiKey: "g", groqModel: "llama" };

  it("con OPENROUTER_API_KEY: OpenRouter principal y Groq de respaldo", () => {
    const setup = createLlmClient({ ...base, openRouterApiKey: "k" });
    expect(setup.groqOnly).toBe(false);
    expect(setup.primary.name).toBe("openrouter");
    expect(setup.fallback?.name).toBe("groq");
  });

  it("sin OPENROUTER_API_KEY: Groq queda como unico modelo", () => {
    const setup = createLlmClient({ ...base, openRouterApiKey: undefined });
    expect(setup.groqOnly).toBe(true);
    expect(setup.primary.name).toBe("groq");
    expect(setup.fallback).toBeUndefined();
  });
});

describe("trimHistory", () => {
  it("se queda con los ultimos mensajes y no pasa del presupuesto total", () => {
    const history: LlmMessage[] = Array.from({ length: 40 }, (_, i) => ({
      role: i % 2 ? "assistant" : "user",
      content: `${i}:${"x".repeat(1_500)}`,
    }));
    const trimmed = trimHistory(history);
    const total = trimmed.reduce((n, m) => n + m.content.length, 0);
    expect(total).toBeLessThanOrEqual(HISTORY_MAX_CHARS);
    expect(trimmed.at(-1)?.content.startsWith("39:")).toBe(true);
    expect(trimmed.length).toBeLessThan(15);
  });

  it("recorta los mensajes largos (salidas de herramientas)", () => {
    const trimmed = trimHistory([{ role: "assistant", content: "y".repeat(50_000) }]);
    expect(trimmed[0]?.content.length).toBeLessThanOrEqual(HISTORY_MAX_CHARS_PER_MESSAGE + 20);
    expect(trimmed[0]?.content).toContain("[recortado]");
  });

  it("no reenvia imagenes de mensajes viejos", () => {
    const trimmed = trimHistory([{ role: "user", content: "foto", images: ["BASE64"] }]);
    expect(trimmed[0]).toEqual({ role: "user", content: "foto" });
  });
});

describe("PatternAnalyzer", () => {
  const analyzer = new PatternAnalyzer(new FakeMemory() as unknown as MemoryRepository);

  it("extractKeywords quita palabras comunes, cortas y repetidas", () => {
    expect(analyzer.extractKeywords("¿Cual es el clima de Medellin? El clima, por favor")).toEqual([
      "cual",
      "clima",
      "medellin",
      "por",
      "favor",
    ]);
  });

  it("extractResponsePatterns reconoce las estructuras de la respuesta", () => {
    const patterns = analyzer.extractResponsePatterns("Primero esto.\n1. Paso\n- punto\nEjemplo: algo\nEn resumen, listo");
    expect(patterns).toEqual(
      expect.arrayContaining([
        "sequential_explanation",
        "summary_conclusion",
        "example_based",
        "numbered_list",
        "bullet_points",
      ]),
    );
  });
});

describe("AgentLoop con un LLM falso", () => {
  let workspace: string;

  beforeAll(async () => {
    workspace = await mkdtemp(path.join(os.tmpdir(), "openhen-loop-"));
    await writeFile(path.join(workspace, "nota.txt"), "contenido de la nota", "utf8");
    await writeFile(path.join(workspace, ".env"), "VARIABLE_FALSA=valor-falso-para-pruebas\n", "utf8");
  });

  afterAll(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  beforeEach(() => {
    // El logger escribe en consola; se silencia para que la salida de las pruebas sea legible.
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  function makeLoop(provider: LlmProvider, maxIterations = 4) {
    const memory = new FakeMemory();
    const loop = new AgentLoop({
      llm: new LlmClient({ primary: provider }),
      memory: memory as unknown as MemoryRepository,
      maxIterations,
      workspaceRoot: workspace,
      unsafeTools: false,
    });
    return { loop, memory };
  }

  it("devuelve la respuesta final y la guarda en memoria", async () => {
    const provider = new FakeProvider("falso", [final("Hola Henry")]);
    const { loop, memory } = makeLoop(provider);

    await expect(loop.run(1, "hola")).resolves.toBe("Hola Henry");
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]?.[0]?.role).toBe("system");
    expect(provider.calls[0]?.at(-1)).toMatchObject({ role: "user", content: "hola" });
    expect(memory.messages.at(-1)).toMatchObject({ role: "assistant", content: "Hola Henry" });
  });

  it("el mensaje del usuario y sus imagenes llegan una sola vez al LLM", async () => {
    const provider = new FakeProvider("falso", [final("primera"), final("segunda")]);
    const { loop, memory } = makeLoop(provider);

    await loop.run(1, "mensaje uno");
    await loop.run(1, "mira esta foto", ["IMAGEN_BASE64"]);

    const sent = provider.calls[1] ?? [];
    expect(sent.filter((m) => m.content === "mira esta foto")).toHaveLength(1);
    expect(JSON.stringify(sent).split("IMAGEN_BASE64")).toHaveLength(2);
    // El historial previo si llega, en orden, antes del mensaje actual.
    expect(sent.map((m) => m.content)).toEqual([expect.any(String), "mensaje uno", "primera", "mira esta foto"]);
    // Y el mensaje se sigue guardando en memoria.
    expect(memory.messages.filter((m) => m.content === "mira esta foto")).toHaveLength(1);
  });

  it("no le manda al LLM historial sin limite", async () => {
    const provider = new FakeProvider("falso", [final("ok")]);
    const { loop, memory } = makeLoop(provider);
    for (let i = 0; i < 30; i += 1) {
      await memory.saveMessage({ userId: 1, role: "assistant", content: "z".repeat(10_000) });
    }

    await loop.run(1, "hola");
    const sent = provider.calls[0] ?? [];
    const historyChars = sent.slice(1, -1).reduce((n, m) => n + m.content.length, 0);
    expect(historyChars).toBeLessThanOrEqual(HISTORY_MAX_CHARS);
    expect(sent.at(-1)).toMatchObject({ role: "user", content: "hola" });
  });

  it("el prompt en modo seguro no anuncia npx ni escrituras en Firebase", async () => {
    const provider = new FakeProvider("falso", [final("ok")]);
    const { loop } = makeLoop(provider);
    await loop.run(1, "hola");
    const prompt = provider.calls[0]?.[0]?.content ?? "";
    expect(prompt).not.toMatch(/\bnpx\b/);
    expect(prompt).toContain("git de solo lectura");
    expect(prompt).not.toContain("CRUD completo");
  });

  it("ejecuta una herramienta y le pasa el resultado al LLM", async () => {
    const provider = new FakeProvider("falso", [
      toolCall("read_text_file", { path: "nota.txt" }),
      final("La nota dice: contenido de la nota"),
    ]);
    const { loop } = makeLoop(provider);

    await expect(loop.run(1, "lee la nota")).resolves.toBe("La nota dice: contenido de la nota");
    expect(provider.calls).toHaveLength(2);
    const toolMessage = provider.calls[1]?.at(-1);
    expect(toolMessage?.role).toBe("user");
    expect(toolMessage?.content).toContain("[RESULTADO HERRAMIENTA 'read_text_file']");
    expect(toolMessage?.content).toContain("contenido de la nota");
  });

  it("no le entrega al LLM el contenido de .env aunque lo pida", async () => {
    const provider = new FakeProvider("falso", [toolCall("read_text_file", { path: ".env" }), final("no pude")]);
    const { loop, memory } = makeLoop(provider);

    await loop.run(1, "muestrame el .env");
    const toolMessage = provider.calls[1]?.at(-1)?.content ?? "";
    expect(toolMessage).toContain("Archivo con credenciales: acceso bloqueado.");
    expect(toolMessage).not.toContain("valor-falso-para-pruebas");
    expect(JSON.stringify(memory.messages)).not.toContain("valor-falso-para-pruebas");
  });

  it("informa al LLM cuando la herramienta no existe", async () => {
    const provider = new FakeProvider("falso", [toolCall("borrar_todo"), final("listo")]);
    const { loop } = makeLoop(provider);

    await loop.run(1, "x");
    expect(provider.calls[1]?.at(-1)?.content).toContain("La herramienta 'borrar_todo' no existe.");
  });

  it("entiende llamadas a herramientas en formato XML", async () => {
    const provider = new FakeProvider("falso", [
      "<tool_call><function=read_text_file><parameter=path>nota.txt</parameter></function></tool_call>",
      final("ok"),
    ]);
    const { loop } = makeLoop(provider);

    await expect(loop.run(1, "x")).resolves.toBe("ok");
    expect(provider.calls[1]?.at(-1)?.content).toContain("contenido de la nota");
  });

  it("acepta texto sin JSON como respuesta final", async () => {
    const provider = new FakeProvider("falso", ["Respuesta en texto plano"]);
    const { loop } = makeLoop(provider);

    await expect(loop.run(1, "x")).resolves.toBe("Respuesta en texto plano");
  });

  it("corta la respuesta final a 3000 caracteres", async () => {
    const provider = new FakeProvider("falso", [final("a".repeat(5000))]);
    const { loop } = makeLoop(provider);

    await expect(loop.run(1, "x")).resolves.toHaveLength(3000);
  });

  it("se detiene al llegar al maximo de iteraciones", async () => {
    const provider = new FakeProvider("falso", [toolCall("list_directory")], true);
    const { loop, memory } = makeLoop(provider, 3);

    await expect(loop.run(1, "x")).resolves.toBe("Alcance el limite de iteraciones. Reintenta mas tarde.");
    expect(provider.calls).toHaveLength(3);
    expect(memory.messages.at(-1)?.content).toBe("Alcance el limite de iteraciones. Reintenta mas tarde.");
  });

  it("devuelve un mensaje de error si el LLM falla", async () => {
    const provider = new FakeProvider("falso", [new Error("sin conexion")]);
    const { loop } = makeLoop(provider);

    await expect(loop.run(1, "x")).resolves.toBe("Lo siento, tuve un error interno fatal. Revisa los logs.");
  });
});

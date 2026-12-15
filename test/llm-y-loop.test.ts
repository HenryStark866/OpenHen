import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentLoop } from "../src/agent/loop.js";
import { PatternAnalyzer } from "../src/learning/patternAnalyzer.js";
import { LlmClient } from "../src/llm/client.js";
import { LlmRateLimitError, type LlmMessage, type LlmProvider, type LlmResult } from "../src/llm/types.js";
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
      .map((m) => ({ role: m.role === "tool" ? "user" : m.role, content: m.content }));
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

  it("no usa el respaldo con otros errores", async () => {
    const primary = new FakeProvider("principal", [new Error("500")]);
    const fallback = new FakeProvider("respaldo", ["x"]);
    await expect(new LlmClient({ primary, fallback }).generate(messages)).rejects.toThrow("500");
    expect(fallback.calls).toHaveLength(0);
  });

  it("propaga el limite de uso si no hay respaldo", async () => {
    const primary = new FakeProvider("principal", [new LlmRateLimitError("429")]);
    await expect(new LlmClient({ primary }).generate(messages)).rejects.toBeInstanceOf(LlmRateLimitError);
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

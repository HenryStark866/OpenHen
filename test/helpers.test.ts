import { afterEach, describe, expect, it, vi } from "vitest";
import { AsyncHelpers, ObjectHelpers, StringHelpers } from "../src/utils/helpers.js";

describe("StringHelpers", () => {
  it("truncate deja igual el texto corto y corta el largo con puntos suspensivos", () => {
    expect(StringHelpers.truncate("hola", 10)).toBe("hola");
    expect(StringHelpers.truncate("hola", 4)).toBe("hola");
    expect(StringHelpers.truncate("hola mundo", 7)).toBe("hola...");
    expect(StringHelpers.truncate("hola mundo", 7)).toHaveLength(7);
    expect(StringHelpers.truncate("", 3)).toBe("");
  });

  it("capitalize pone en mayuscula solo la primera letra", () => {
    expect(StringHelpers.capitalize("medellin")).toBe("Medellin");
    expect(StringHelpers.capitalize("ñandu")).toBe("Ñandu");
    expect(StringHelpers.capitalize("")).toBe("");
  });

  it("isEmptyOrWhitespace detecta texto vacio o en blanco", () => {
    expect(StringHelpers.isEmptyOrWhitespace("")).toBe(true);
    expect(StringHelpers.isEmptyOrWhitespace(" \t\n")).toBe(true);
    expect(StringHelpers.isEmptyOrWhitespace(" a ")).toBe(false);
  });

  it("extractUrls encuentra las URLs http y https", () => {
    const text = "Mira https://example.com/a?b=1 y http://www.ejemplo.org, no ftp://x.com";
    expect(StringHelpers.extractUrls(text)).toEqual(["https://example.com/a?b=1", "http://www.ejemplo.org"]);
    expect(StringHelpers.extractUrls("sin enlaces")).toEqual([]);
  });

  it("formatNumber agrega separadores de miles", () => {
    expect(StringHelpers.formatNumber(0)).toBe("0");
    expect(StringHelpers.formatNumber(999)).toBe("999");
    expect(StringHelpers.formatNumber(1000)).toBe("1,000");
    expect(StringHelpers.formatNumber(1234567)).toBe("1,234,567");
    expect(StringHelpers.formatNumber(-1234567)).toBe("-1,234,567");
  });

  it("formatNumber no mete separadores en los decimales", () => {
    expect(StringHelpers.formatNumber(1234.5)).toBe("1,234.5");
    expect(StringHelpers.formatNumber(1234.5678)).toBe("1,234.5678");
  });
});

describe("ObjectHelpers", () => {
  it("deepClone crea una copia independiente", () => {
    const original = { a: { b: [1, 2] } };
    const copy = ObjectHelpers.deepClone(original);
    copy.a.b.push(3);
    expect(original.a.b).toEqual([1, 2]);
  });

  it("deepMerge combina objetos anidados sin modificar el original", () => {
    const target = { a: 1, nested: { x: 1, y: 2 }, list: [1] };
    const source = { nested: { y: 20, z: 30 }, list: [2], extra: "si" };
    const merged = ObjectHelpers.deepMerge(target, source);
    expect(merged).toEqual({ a: 1, nested: { x: 1, y: 20, z: 30 }, list: [2], extra: "si" });
    expect(target).toEqual({ a: 1, nested: { x: 1, y: 2 }, list: [1] });
  });

  it("deepMerge reemplaza un valor simple por un objeto", () => {
    expect(ObjectHelpers.deepMerge({ a: 1 }, { a: { b: 2 } })).toEqual({ a: { b: 2 } });
  });

  it("get lee rutas anidadas y usa el valor por defecto si faltan", () => {
    const obj = { a: { b: { c: 0 } }, n: null };
    expect(ObjectHelpers.get(obj, "a.b.c")).toBe(0);
    expect(ObjectHelpers.get(obj, "a.x.c", "def")).toBe("def");
    expect(ObjectHelpers.get(obj, "n.x", "def")).toBe("def");
    expect(ObjectHelpers.get(null, "a", "def")).toBe("def");
    expect(ObjectHelpers.get("texto", "length", "def")).toBe("def");
  });

  it("isObject solo acepta objetos planos", () => {
    expect(ObjectHelpers.isObject({})).toBe(true);
    expect(ObjectHelpers.isObject([])).toBe(false);
    expect(ObjectHelpers.isObject(null)).toBe(false);
    expect(ObjectHelpers.isObject("x")).toBe(false);
  });
});

describe("AsyncHelpers", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("delay espera el tiempo indicado", async () => {
    vi.useFakeTimers();
    let done = false;
    const promise = AsyncHelpers.delay(1000).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await promise;
    expect(done).toBe(true);
  });

  it("retry reintenta hasta que la funcion funciona", async () => {
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("1"))
      .mockRejectedValueOnce(new Error("2"))
      .mockResolvedValue("ok");
    await expect(AsyncHelpers.retry(fn, 3, 0)).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("retry se rinde despues del maximo de intentos", async () => {
    const fn = vi.fn<() => Promise<string>>().mockRejectedValue(new Error("siempre falla"));
    await expect(AsyncHelpers.retry(fn, 3, 0)).rejects.toThrow("siempre falla");
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("retry no reintenta si shouldRetry dice que no", async () => {
    const fn = vi.fn<() => Promise<string>>().mockRejectedValue(new Error("fatal"));
    await expect(AsyncHelpers.retry(fn, 5, 0, () => false)).rejects.toThrow("fatal");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("batch procesa todo en orden sin pasar del limite de concurrencia", async () => {
    let running = 0;
    let maxRunning = 0;
    const processor = async (n: number) => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      await new Promise((r) => setTimeout(r, 1));
      running -= 1;
      return n * 2;
    };
    const result = await AsyncHelpers.batch([1, 2, 3, 4, 5, 6, 7], processor, 3);
    expect(result).toEqual([2, 4, 6, 8, 10, 12, 14]);
    expect(maxRunning).toBe(3);
  });

  it("batch con lista vacia devuelve lista vacia", async () => {
    await expect(AsyncHelpers.batch([], async (x) => x)).resolves.toEqual([]);
  });
});

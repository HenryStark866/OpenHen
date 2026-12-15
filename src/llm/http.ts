import { LlmAuthError, LlmRateLimitError, LlmUnavailableError } from "./types.js";

/** Tiempo maximo de una llamada de chat a un LLM. */
export const CHAT_TIMEOUT_MS = 30_000;
/** Tiempo maximo de una llamada de audio (transcripcion o sintesis de voz). */
export const AUDIO_TIMEOUT_MS = 60_000;

/**
 * fetch con tiempo limite. Traduce los errores de red y de tiempo agotado a
 * LlmUnavailableError, para que el cliente sepa que puede usar el respaldo.
 */
export async function fetchWithTimeout(
  service: string,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    if (name === "TimeoutError" || name === "AbortError") {
      throw new LlmUnavailableError(`${service} no respondio en ${Math.round(timeoutMs / 1000)} s.`);
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new LlmUnavailableError(`${service}: error de red (${detail}).`);
  }
}

/**
 * Lanza el error adecuado si la respuesta no fue exitosa.
 * - 401/403: LlmAuthError (clave mala; no se usa el respaldo).
 * - 429: LlmRateLimitError. 402, 408 y 5xx: LlmUnavailableError (se usa el respaldo).
 * - Otros 4xx: Error comun (la peticion esta mal; reintentar no ayuda).
 */
export async function ensureOk(service: string, keyVariable: string, response: Response): Promise<void> {
  if (response.ok) {
    return;
  }
  const status = response.status;
  // El cuerpo puede ser largo o traer datos de la peticion; se recorta.
  const body = (await response.text().catch(() => "")).slice(0, 500);

  if (status === 401 || status === 403) {
    throw new LlmAuthError(`${service} rechazo la clave (${status}). Revisa ${keyVariable}.`);
  }
  if (status === 429) {
    throw new LlmRateLimitError(`${service}: limite de uso alcanzado (429).`);
  }
  if (status === 402 || status === 408 || status >= 500) {
    throw new LlmUnavailableError(`${service} no disponible (${status}): ${body}`);
  }
  throw new Error(`${service} error (${status}): ${body}`);
}

/** Lee el JSON de la respuesta; si el tiempo limite corta la lectura, es una falla pasajera. */
export async function readJson<T>(service: string, response: Response): Promise<T> {
  try {
    return (await response.json()) as T;
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    if (name === "TimeoutError" || name === "AbortError") {
      throw new LlmUnavailableError(`${service} no termino de responder a tiempo.`);
    }
    throw new LlmUnavailableError(`${service} devolvio una respuesta que no es JSON valido.`);
  }
}

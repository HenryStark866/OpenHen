export type LlmRole = "system" | "user" | "assistant" | "tool";

export type LlmMessage = {
  role: LlmRole;
  content: string;
  images?: string[]; // base64 strings
};

export type LlmResult = {
  text: string;
  provider: string;
  model: string;
};

export type LlmProvider = {
  name: string;
  generate(messages: LlmMessage[]): Promise<LlmResult>;
};

/**
 * Falla pasajera del proveedor: tiempo agotado, red caida, error 5xx, falta
 * de saldo (402) o limite de uso (429). El cliente pasa al respaldo.
 */
export class LlmUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LlmUnavailableError";
  }
}

export class LlmRateLimitError extends LlmUnavailableError {
  constructor(message: string) {
    super(message);
    this.name = "LlmRateLimitError";
  }
}

/** La clave fue rechazada (401/403). No se reintenta: hay que corregir la configuracion. */
export class LlmAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LlmAuthError";
  }
}

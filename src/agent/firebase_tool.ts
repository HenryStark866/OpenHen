import { ToolResult, ToolExecutionContext } from "./tools.js";

const READ_OPS = new Set(["get"]);
const WRITE_OPS = new Set(["set", "update", "push", "delete"]);
/** Caracteres que Firebase no acepta en una llave, mas caracteres de control. */
const INVALID_SEGMENT = /[.$#[\]\\\u0000-\u001f\u007f]/;

/**
 * Convierte la ruta que manda el modelo en una ruta dentro de `users/<userId>`.
 *
 * - `notes/x`, `/notes/x` y `users/<userId>/notes/x` apuntan al mismo lugar.
 * - `users/<otroId>/...` y `users` a secas se rechazan.
 * - Se rechazan segmentos vacios (`a//b`), `.` y `..`, y los caracteres que
 *   Firebase no permite en una llave.
 *
 * Devuelve la ruta final o un mensaje de error.
 */
export function resolveUserDbPath(userId: number, rawPath: string): { path: string } | { error: string } {
  if (!Number.isInteger(userId) || userId <= 0) {
    return { error: "No se pudo identificar al usuario para acceder a Firebase." };
  }

  const trimmed = rawPath.trim().replace(/^\/+/, "").replace(/\/+$/, "");
  const segments = trimmed === "" ? [] : trimmed.split("/");

  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      return { error: "Ruta invalida: no se permiten segmentos vacios, '.' ni '..'." };
    }
    if (INVALID_SEGMENT.test(segment)) {
      return { error: `Ruta invalida: el segmento '${segment}' tiene caracteres no permitidos (. $ # [ ]).` };
    }
  }

  const own = String(userId);
  let relative = segments;
  if (segments[0] === "users") {
    if (segments[1] !== own) {
      return { error: `Solo puedes acceder a tus propios datos (users/${own}/...).` };
    }
    relative = segments.slice(2);
  }

  return { path: ["users", own, ...relative].join("/") };
}

// Acepta tanto "op" como "operation" para mayor compatibilidad
export async function firebase_master_tool(
  context: ToolExecutionContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const op = (typeof args.operation === "string" ? args.operation : typeof args.op === "string" ? args.op : "").toLowerCase().trim();
  const rawPath = typeof args.path === "string" ? args.path : "";
  const data = args.data ?? args.value ?? null;

  if (!op) {
    return { ok: false, error: "Debes enviar 'operation' (get, set, push, delete, update)." };
  }
  if (!READ_OPS.has(op) && !WRITE_OPS.has(op)) {
    return { ok: false, error: `Operación no soportada: '${op}'. Usa: get, set, push, update, delete.` };
  }
  if (!rawPath.trim()) {
    return { ok: false, error: "Debes enviar 'path' (ej: notes o users/<tuId>/notes)." };
  }

  const resolved = resolveUserDbPath(context.userId, rawPath);
  if ("error" in resolved) {
    return { ok: false, error: resolved.error };
  }
  const path = resolved.path;

  if (WRITE_OPS.has(op)) {
    if (!context.unsafeTools) {
      return {
        ok: false,
        error: `La operación '${op}' de firebase_master requiere OPENHEN_UNSAFE_TOOLS=true. En modo seguro solo se permite 'get'.`,
      };
    }
    // Nunca reemplazar ni borrar de un golpe toda la informacion del usuario.
    if (path === `users/${context.userId}` && (op === "set" || op === "delete")) {
      return { ok: false, error: `No se permite '${op}' sobre la raiz de tus datos; usa una ruta mas especifica.` };
    }
  }

  try {
    const ref = context.memory.firebaseRef.ref(path);

    switch (op) {
      case "get": {
        const snap = await ref.once("value");
        return { ok: true, data: snap.val() };
      }
      case "set": {
        await ref.set(data);
        return { ok: true, data: { message: "Set OK", path } };
      }
      case "update": {
        if (typeof data !== "object" || !data || Array.isArray(data)) {
          return { ok: false, error: "Para 'update' debes enviar un objeto en 'data'." };
        }
        // update() acepta llaves con '/', asi que cada llave se valida como ruta.
        for (const key of Object.keys(data)) {
          const child = resolveUserDbPath(context.userId, `${path}/${key}`);
          if ("error" in child || !child.path.startsWith(`${path}/`)) {
            return { ok: false, error: `Llave invalida en 'data': '${key}'.` };
          }
        }
        await ref.update(data as object);
        return { ok: true, data: { message: "Update OK", path } };
      }
      case "push": {
        const newRef = await ref.push(data);
        return { ok: true, data: { message: "Push OK", key: newRef.key, path } };
      }
      case "delete": {
        await ref.remove();
        return { ok: true, data: { message: "Delete OK", path } };
      }
      default:
        return { ok: false, error: `Operación no soportada: '${op}'.` };
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Error desconocido en Firebase";
    console.error("[firebase_master_tool] Error:", msg);
    return { ok: false, error: msg };
  }
}

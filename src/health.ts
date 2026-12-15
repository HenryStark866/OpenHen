import * as http from "node:http";
import { readFileSync } from "node:fs";

/**
 * Servidor de salud (health check) sin dependencias externas.
 *
 * El hosting (Railway, Render, Docker) llama a GET /healthz para saber si el
 * proceso esta sano. Respondemos JSON con el estado de cada pieza y:
 *   - 200 si el bot de Telegram esta escuchando mensajes,
 *   - 503 si no lo esta (arrancando, detenido o caido).
 */

export type TelegramState =
  | "iniciando" // bot.start() llamado, todavia sin conectar con Telegram
  | "activo" // escuchando mensajes (long polling)
  | "conflicto" // Telegram dice que otra instancia usa el mismo token (error 409)
  | "detenido"; // apagado o caido

export type HealthState = {
  telegram: TelegramState;
  /** Momento en que empezo el conflicto 409 actual (ms epoch). */
  conflictSince?: number;
  firebaseInitialized: boolean;
  shuttingDown: boolean;
};

/**
 * Durante un despliegue sin caida (Railway/Render), la instancia nueva arranca
 * mientras la vieja sigue escuchando el mismo token, y Telegram le responde 409
 * a la nueva. El hosting solo apaga la vieja cuando la nueva esta sana. Para no
 * quedar en un punto muerto, un conflicto reciente se reporta como "degradado"
 * con 200. Si el conflicto dura mas que esto, ya es un problema real: 503.
 */
export const CONFLICT_GRACE_MS = 5 * 60 * 1000;

const startedAt = new Date();

function readVersion(): string {
  try {
    // dist/health.js y src/health.ts estan un nivel por debajo de package.json
    const pkgUrl = new URL("../package.json", import.meta.url);
    const pkg = JSON.parse(readFileSync(pkgUrl, "utf8")) as { version?: string };
    return pkg.version ?? "desconocida";
  } catch {
    return process.env.npm_package_version ?? "desconocida";
  }
}

const version = readVersion();
// Railway y Render exponen el commit desplegado; sirve para confirmar un rollback.
const commit =
  process.env.RAILWAY_GIT_COMMIT_SHA?.slice(0, 7) ??
  process.env.RENDER_GIT_COMMIT?.slice(0, 7) ??
  undefined;

export function buildHealthReport(state: HealthState, now = Date.now()) {
  const inConflictGrace =
    state.telegram === "conflicto" &&
    state.conflictSince !== undefined &&
    now - state.conflictSince < CONFLICT_GRACE_MS;

  let status: "ok" | "degradado" | "error";
  if (state.shuttingDown) {
    status = "error";
  } else if (state.telegram === "activo") {
    status = "ok";
  } else if (inConflictGrace) {
    status = "degradado";
  } else {
    status = "error";
  }

  const httpCode = status === "error" ? 503 : 200;

  return {
    httpCode,
    body: {
      status,
      version,
      ...(commit ? { commit } : {}),
      uptimeSeconds: Math.round(process.uptime()),
      startedAt: startedAt.toISOString(),
      telegram: {
        running: state.telegram === "activo",
        state: state.telegram,
      },
      firebase: {
        initialized: state.firebaseInitialized,
      },
      shuttingDown: state.shuttingDown,
    },
  };
}

export function createHealthServer(getState: () => HealthState): http.Server {
  return http.createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    const method = req.method ?? "GET";

    if ((path === "/healthz" || path === "/") && (method === "GET" || method === "HEAD")) {
      const { httpCode, body } = buildHealthReport(getState());
      const payload = JSON.stringify(body);
      res.writeHead(httpCode, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Length": Buffer.byteLength(payload),
      });
      res.end(method === "HEAD" ? undefined : payload);
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "no encontrado" }));
  });
}

import "dotenv/config";
import type * as http from "node:http";
import type admin from "firebase-admin";
import { GrammyError, type Bot, type Context } from "grammy";
import { AgentLoop } from "./agent/loop.js";
import { loadConfig } from "./config/env.js";
import { initializeFirebase } from "./db/firebase.js";
import { createHealthServer, type HealthState } from "./health.js";
import { createLlmClient } from "./llm/factory.js";
import { GroqWhisper } from "./llm/providers/groq-whisper.js";
import { ElevenLabs } from "./llm/providers/elevenlabs.js";
import { MemoryRepository } from "./memory/repository.js";
import { createTelegramBot } from "./telegram/bot.js";
import { Logger } from "./utils/logger.js";
import { PerformanceMonitor } from "./utils/performance.js";
import { MoneyCoach } from "./coaching/moneyCoach.js";

/** Tiempo maximo para apagar en orden antes de forzar la salida. */
const SHUTDOWN_TIMEOUT_MS = 8_000;
/** Espera entre reintentos cuando Telegram responde 409 (otra instancia activa). */
const CONFLICT_RETRY_MIN_MS = 5_000;
const CONFLICT_RETRY_MAX_MS = 30_000;

// ── Estado compartido con el servidor de salud ─────────────────────────────
const health: HealthState = {
  telegram: "detenido",
  firebaseInitialized: false,
  shuttingDown: false,
};

let server: http.Server | undefined;
let bot: Bot<Context> | undefined;
let botLoop: Promise<void> | undefined;
let coach: MoneyCoach | undefined;
let firebaseApp: admin.app.App | undefined;

function errorMeta(error: unknown): Record<string, unknown> {
  return {
    error: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined,
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ── Errores que nadie atrapo: registrar y salir con 1 ──────────────────────
// Un proceso en estado desconocido es peor que uno reiniciado. El hosting
// (restartPolicy ON_FAILURE / restart: unless-stopped) lo vuelve a levantar.
process.on("unhandledRejection", (reason) => {
  Logger.getInstance().fatal("main", "Promesa rechazada sin manejar", errorMeta(reason));
  process.exit(1);
});
process.on("uncaughtException", (error) => {
  Logger.getInstance().fatal("main", "Excepcion no atrapada", errorMeta(error));
  process.exit(1);
});

// ── Apagado ordenado (SIGTERM del hosting, Ctrl+C en local) ────────────────
async function shutdown(signal: string): Promise<void> {
  if (health.shuttingDown) return;
  health.shuttingDown = true;
  const logger = Logger.getInstance();
  logger.info("main", `Recibi ${signal}, apagando en orden...`);

  // Si algo se queda colgado, salimos igual antes de que el hosting mate el proceso.
  const forceExit = setTimeout(() => {
    logger.error("main", `El apagado tardo mas de ${SHUTDOWN_TIMEOUT_MS} ms, forzando salida`);
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExit.unref();

  try {
    coach?.stop();

    // Deja de pedir mensajes a Telegram y confirma el ultimo recibido.
    if (bot?.isRunning()) {
      await bot.stop().catch((e) => logger.warn("main", "Error deteniendo el bot", errorMeta(e)));
      // Espera a que termine el mensaje que se estaba procesando.
      await botLoop?.catch(() => undefined);
    }
    health.telegram = "detenido";

    if (server?.listening) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }

    // Cierra la conexion abierta con Firebase Realtime Database.
    await firebaseApp?.delete().catch(() => undefined);

    logger.info("main", "Apagado completo");
    clearTimeout(forceExit);
    process.exit(0);
  } catch (error) {
    logger.error("main", "Error durante el apagado", errorMeta(error));
    process.exit(1);
  }
}

process.once("SIGTERM", () => void shutdown("SIGTERM"));
process.once("SIGINT", () => void shutdown("SIGINT"));

// ── Bucle del bot con reintento ante 409 ───────────────────────────────────
// Telegram solo permite un proceso escuchando por token. En un despliegue sin
// caida, la instancia vieja sigue viva unos segundos: reintentamos en vez de morir.
async function runBot(theBot: Bot<Context>): Promise<void> {
  const logger = Logger.getInstance();
  let retryMs = CONFLICT_RETRY_MIN_MS;

  while (!health.shuttingDown) {
    health.telegram = "iniciando";
    try {
      await theBot.start({
        onStart: (info) => {
          health.telegram = "activo";
          health.conflictSince = undefined;
          retryMs = CONFLICT_RETRY_MIN_MS;
          logger.info("main", `Bot de Telegram escuchando como @${info.username}`);
        },
      });
      // start() solo termina sin error cuando alguien llamo a bot.stop().
      if (health.shuttingDown) return;
      throw new Error("El bot de Telegram dejo de escuchar sin que se pidiera apagarlo");
    } catch (error) {
      if (health.shuttingDown) return;
      if (error instanceof GrammyError && error.error_code === 409) {
        health.telegram = "conflicto";
        health.conflictSince ??= Date.now();
        logger.warn(
          "main",
          `Telegram reporta otra instancia con el mismo token (409). Reintento en ${retryMs / 1000}s`,
        );
        await sleep(retryMs);
        retryMs = Math.min(retryMs * 2, CONFLICT_RETRY_MAX_MS);
        continue;
      }
      health.telegram = "detenido";
      throw error;
    }
  }
}

async function main(): Promise<void> {
  Logger.initialize();
  PerformanceMonitor.initialize();
  const logger = Logger.getInstance();

  // El servidor de salud arranca primero: asi el hosting ve el puerto abierto
  // y /healthz responde 503 con detalle mientras todo inicia.
  const port = Number(process.env.PORT) || 3000;
  server = createHealthServer(() => health);
  server.on("error", (error) => {
    logger.fatal("main", "No pude abrir el servidor de salud", errorMeta(error));
    process.exit(1);
  });
  server.listen(port, () => {
    logger.info("main", `Servidor de salud escuchando en el puerto ${port} (GET /healthz)`);
  });

  const config = loadConfig();
  logger.info("main", "Configuration loaded successfully");

  logger.info("main", "Initializing Firebase...");
  firebaseApp = initializeFirebase(config.firebaseDatabaseUrl);
  const memory = new MemoryRepository(firebaseApp);
  health.firebaseInitialized = true;
  logger.info("main", "Firebase initialized successfully");

  logger.info("main", "Setting up LLM providers...");
  const { llm, primary, groqOnly } = createLlmClient(config);
  if (groqOnly) {
    logger.warn(
      "main",
      "Sin OPENROUTER_API_KEY: Groq queda como unico modelo. El bot responde, pero no puede ver imagenes.",
    );
  }
  logger.info("main", `Modelo principal: ${primary.name}${groqOnly ? "" : ` (${config.openRouterModel}), respaldo: groq (${config.groqModel})`}`);
  const agent = new AgentLoop({
    llm,
    memory,
    maxIterations: config.maxAgentIterations,
    workspaceRoot: process.cwd(),
    unsafeTools: config.unsafeTools,
  });
  logger.info("main", "LLM providers configured successfully");
  if (config.unsafeTools) {
    logger.warn(
      "main",
      "OPENHEN_UNSAFE_TOOLS=true: el agente puede ejecutar cualquier comando. No lo actives en produccion.",
    );
  }

  const whisper = config.audioEnabled
    ? new GroqWhisper({ apiKey: config.groqApiKey, model: config.groqWhisperModel })
    : undefined;

  const tts = config.audioEnabled
    ? new ElevenLabs({
        apiKey: config.elevenlabsApiKey,
        voiceId: config.elevenlabsVoiceId,
      })
    : undefined;

  logger.info("main", "Creating Telegram bot...");
  bot = createTelegramBot({
    token: config.telegramBotToken,
    allowedUserIds: config.allowedUserIds,
    agent,
    whisper,
    tts,
  });

  // ── MoneyCoach: Motor de Coaching Financiero Adaptativo ──────────────────
  logger.info("main", "🧠 Iniciando Motor de Coaching Financiero...");
  coach = new MoneyCoach({
    db: memory.firebaseRef,
    llm,
    botToken: config.telegramBotToken,
    userIds: config.allowedUserIds,
  });
  coach.start();

  logger.info("main", "🚀 OpenHen bot activo con Coaching Financiero habilitado.");
  botLoop = runBot(bot);
  await botLoop;
}

main().catch((error) => {
  if (health.shuttingDown) return;
  Logger.getInstance().fatal("main", "Failed to start OpenHen bot", errorMeta(error));
  process.exit(1);
});

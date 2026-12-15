# Seguridad de OpenHen

## Qué pasó

Hasta este cambio, el repositorio público tenía dos archivos con claves reales:
`railway_env.txt` y `firebase_sa_compact.txt`. Este PR los borra, pero **siguen en
el historial de Git**: cualquiera que haya clonado el repo, o que mire commits
viejos, todavía puede verlos. Por eso la única protección real es **cambiar las claves**.

## Lista para rotar las claves (la haces tú)

Rotar = crear una clave nueva, ponerla en el hosting y anular la vieja.

| Servicio | Dónde se cambia | Variable |
|---|---|---|
| Telegram | @BotFather → `/revoke` sobre el bot | `TELEGRAM_BOT_TOKEN` |
| Groq | console.groq.com → API Keys | `GROQ_API_KEY` |
| OpenRouter | openrouter.ai → Keys | `OPENROUTER_API_KEY` |
| ElevenLabs | elevenlabs.io → Profile → API Keys | `ELEVENLABS_API_KEY` |
| Firebase | Google Cloud Console → IAM → Cuentas de servicio → Claves: borra la clave vieja y crea una nueva | `FIREBASE_SERVICE_ACCOUNT` |

Después de rotar:
1. Carga los valores nuevos como variables de entorno en el hosting (nunca en un archivo del repo).
2. Revisa en cada panel si hubo uso raro de las claves viejas (consumo, cobros, llamadas).

## Opcional: limpiar el historial

Con las claves ya rotadas, las viejas no sirven aunque sigan en el historial. Si
igual quieres borrarlas del historial, se reescribe con `git filter-repo` y un
*force push* a `master`. Eso cambia todos los commits, así que solo se hace con tu sí.
Otra opción más simple es volver el repo privado desde Settings de GitHub.

## Reglas que quedan en el código

- **Archivos de credenciales bloqueados:** las herramientas del agente no pueden
  leer, escribir ni listar `.env`, `service-account*.json`, `firebase_sa*`,
  `*_env.txt`, `*.pem` ni `*.key`. Así, si el bot lee una página web con
  instrucciones maliciosas (*prompt injection*), no puede sacar tus claves.
- **Comandos sin shell:** `execute_command` ya no pasa por una shell en Linux, y
  rechaza `; & | < > $` y comillas invertidas. Antes, algo como
  `git status && curl ...` corría los dos comandos.
- **Sin código en línea:** en modo seguro se bloquea `node -e`, `node -p` y similares.
- **`OPENHEN_UNSAFE_TOOLS`:** si está en `true`, el agente puede correr cualquier
  comando. El bot ahora avisa en el log al arrancar. En producción debe ir en `false`.
- **CI:** cada PR pasa por Gitleaks (busca claves nuevas) y por la compilación de TypeScript.

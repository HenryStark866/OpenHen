# Desplegar OpenHen en producción (24/7)

Esta guía explica cómo dejar el bot corriendo todo el día, todos los días, en la
nube. Va paso a paso y explica el *porqué* de cada cosa, para que entiendas lo
que estás haciendo y no solo lo copies.

> **Antes de empezar: rota las claves.** Las claves viejas estuvieron públicas en
> el historial del repo. Primero crea claves nuevas y anula las viejas siguiendo
> [`docs/SEGURIDAD.md`](SEGURIDAD.md). Solo después cárgalas en el hosting.

---

## 1. Por qué un servidor "siempre encendido"

OpenHen usa **long polling**: el bot le pregunta a Telegram, una y otra vez,
"¿hay mensajes nuevos?". Eso significa que **el proceso tiene que estar vivo todo
el tiempo**. Si se apaga, nadie le pregunta a Telegram y el bot deja de contestar.

Por eso no sirven:

- **Vercel**: corre funciones cortas que se apagan a los segundos. No mantiene un
  proceso vivo.
- **Render plan gratis (free)**: apaga ("duerme") el servicio tras unos 15 minutos
  sin tráfico HTTP. El bot no recibe tráfico HTTP (él es quien llama a Telegram),
  así que se dormiría y quedaría mudo.

Sí sirven:

- **Railway** (recomendado): corre contenedores sin dormirlos y despliega desde
  GitHub con el `railway.json` del repo.
- **Render con plan pago** (Starter o superior).
- Un servidor propio con Docker (`docker compose up -d`).

### Una sola copia del bot

Telegram solo deja que **un proceso** escuche por cada token. Si hay dos (por
ejemplo, el de la nube y uno en tu PC con `npm run dev`), Telegram le responde
**error 409** al segundo. Por eso:

- `railway.json` y `render.yaml` piden **1 réplica**. No la subas.
- Si pruebas en local, usa **otro bot** (otro token de @BotFather) o apaga el de
  la nube mientras tanto.

Durante un despliegue nuevo, la versión vieja y la nueva conviven unos segundos.
El código ya maneja eso: la nueva reintenta en silencio hasta que la vieja se
apaga (ver la sección 5).

---

## 2. Qué trae el repo para producción

| Archivo | Para qué sirve |
|---|---|
| `Dockerfile` | Construye la imagen en dos etapas: compila TypeScript y luego arma una imagen liviana solo con lo necesario (dependencias de producción, `dist/` y ffmpeg). Corre como el usuario `node`, **no como root**. |
| `.dockerignore` | Evita que `.env`, credenciales, `node_modules` o `.git` terminen dentro de la imagen. |
| `railway.json` | Le dice a Railway: usa el Dockerfile, revisa `/healthz`, 1 réplica, y reinicia si el proceso se cae. |
| `render.yaml` | Lo mismo para Render (Blueprint). Viene en `plan: free`: **cámbialo a `starter`** si quieres 24/7. |
| `docker-compose.yml` | Para correrlo en tu propio servidor o PC. |
| `GET /healthz` | Endpoint de salud que el hosting consulta para saber si el bot está bien. |

---

## 3. Variables de entorno

Son las mismas de `.env.example`. **Nunca las pongas en un archivo del repo**: se
cargan en el panel del hosting.

| Variable | ¿Obligatoria? | Qué es |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | Sí | Token del bot (de @BotFather). Secreto. |
| `TELEGRAM_ALLOWED_USER_IDS` | Sí | IDs numéricos de Telegram que pueden hablarle al bot, separados por coma. |
| `GROQ_API_KEY` | Sí | Clave de Groq (modelo de respaldo y transcripción de audio). Secreto. |
| `GROQ_MODEL` | No | Modelo de Groq. Por defecto `llama-3.3-70b-versatile`. |
| `OPENROUTER_API_KEY` | Sí, en la práctica | Clave de OpenRouter, el modelo principal. Secreto. |
| `OPENROUTER_MODEL` | No | Hoy el código usa un modelo fijo; esta variable todavía no se lee. |
| `FIREBASE_DATABASE_URL` | Sí | URL de tu Realtime Database. |
| `FIREBASE_SERVICE_ACCOUNT` | Sí | El JSON **completo** de la cuenta de servicio, en **una sola línea**. Secreto. |
| `MAX_AGENT_ITERATIONS` | No | Pasos máximos del agente por mensaje (1 a 12). Por defecto 6. |
| `OPENHEN_UNSAFE_TOOLS` | No | **Déjala en `false`.** En `true` el agente puede correr cualquier comando en el servidor. |
| `AUDIO_ENABLED` | No | `true` para notas de voz. Por defecto `true`. |
| `GROQ_WHISPER_MODEL` | No | Modelo de transcripción. Por defecto `whisper-large-v3`. |
| `ELEVENLABS_API_KEY` | Si usas voz | Clave de ElevenLabs para responder con audio. Secreto. |
| `ELEVENLABS_VOICE_ID` | No | Voz de ElevenLabs. |
| `PORT` | No | **No la pongas**: Railway y Render la ponen solos. En local, 3000. |

`DB_PATH` aparece en `.env.example`, pero la memoria vive en Firebase, así que en
la nube no hace falta.

**Truco para `FIREBASE_SERVICE_ACCOUNT`:** el archivo JSON de Google viene en
varias líneas. Para dejarlo en una sola, en tu PC:

```bash
jq -c . service-account.json
```

Copia lo que imprime y pégalo como valor de la variable. Luego **borra el archivo
de tu carpeta de descargas**: es una llave de acceso a tu base de datos.

---

## 4. Railway (recomendado)

1. Entra a [railway.com](https://railway.com) e inicia sesión con GitHub. Para
   que no se apague, el proyecto debe estar en un plan pago (Hobby o superior);
   revisa el precio actual en su página.
2. **New Project → Deploy from GitHub repo** y elige `OpenHen`.
   Railway lee `railway.json` solo: sabe que tiene que usar el `Dockerfile` y
   revisar `/healthz`.
3. Antes de que termine el primer despliegue, ve a la pestaña **Variables** del
   servicio. Con **Raw Editor** puedes pegar todas de una vez en formato
   `NOMBRE=valor`, una por línea. Usa la tabla de la sección 3.
   Pon `OPENHEN_UNSAFE_TOOLS=false`.
4. Guarda. Railway vuelve a desplegar con las variables.
5. No necesitas dominio público: el bot no recibe visitas, él llama a Telegram.
   Railway revisa `/healthz` por dentro.
6. En **Settings → Deploy** confirma que haya **1 réplica**.

Qué pasa en cada despliegue: Railway construye la imagen, arranca el contenedor y
espera a que `/healthz` responda 200 (hasta 5 minutos). Solo entonces apaga la
versión anterior. Si nunca responde 200, deja la versión vieja funcionando y marca
el despliegue como fallido. Así un error no te tumba el bot.

Desde ahí, cada `push` a la rama que conectaste despliega solo.

---

## 5. Render (plan pago)

1. En [render.com](https://render.com): **New → Blueprint** y elige el repo.
   Render lee `render.yaml`.
2. **Importante:** en `render.yaml` cambia `plan: free` por `plan: starter` (o
   elígelo en el panel). En free el bot se duerme.
3. Render te pide los valores de las variables marcadas como secretas
   (`sync: false`). Las demás ya vienen con su valor, incluida
   `OPENHEN_UNSAFE_TOOLS=false`.
4. Crea el servicio. El Health Check Path ya queda en `/healthz`.

A diferencia de Railway, Render sigue revisando `/healthz` mientras el servicio
corre, y si falla varias veces seguidas, reinicia el contenedor.

---

## 6. Verificar que está vivo: `/healthz`

El bot abre un pequeño servidor HTTP en `PORT`. Responde en `/healthz` (y también
en `/`) con un JSON como este:

```json
{
  "status": "ok",
  "version": "0.1.0",
  "commit": "a1b2c3d",
  "uptimeSeconds": 3600,
  "startedAt": "2026-12-15T12:00:00.000Z",
  "telegram": { "running": true, "state": "activo" },
  "firebase": { "initialized": true },
  "shuttingDown": false
}
```

Cómo leerlo:

| `status` | Código HTTP | Qué significa |
|---|---|---|
| `ok` | 200 | El bot está escuchando mensajes. Todo bien. |
| `degradado` | 200 | Telegram dice que hay otra copia del bot con el mismo token (409). Es normal unos segundos durante un despliegue. Se tolera hasta 5 minutos para que el hosting pueda apagar la versión vieja. |
| `error` | 503 | El bot no está escuchando: arrancando, apagándose, o el conflicto 409 ya duró más de 5 minutos (¿quedó un `npm run dev` prendido en tu PC?). |

`commit` aparece en Railway y Render: son los primeros 7 caracteres del commit
desplegado. Sirve para confirmar qué versión está corriendo, por ejemplo después de
un rollback.

Para probarlo:

- **Railway / Render**: si le generas un dominio público al servicio, abre
  `https://TU-DOMINIO/healthz` en el navegador. Si no, mira el estado del
  despliegue (verde = `/healthz` respondió 200).
- **Local con Docker**:

  ```bash
  docker compose up -d --build
  curl http://127.0.0.1:3000/healthz
  docker compose ps      # la columna STATUS dice "healthy" cuando /healthz da 200
  ```

La prueba definitiva igual es mandarle un mensaje al bot por Telegram.

---

## 7. Ver los logs

Los logs salen por la salida estándar con este formato:
`[fecha] [NIVEL] [componente] mensaje {datos}`.

- **Railway**: entra al servicio → pestaña **Deployments** → clic en el despliegue
  → **View Logs**. Con la CLI: `railway logs`.
- **Render**: servicio → pestaña **Logs**.
- **Docker local**: `docker compose logs -f openhen-bot`.

Mensajes que conviene reconocer:

- `Bot de Telegram escuchando como @...` → arrancó bien.
- `Telegram reporta otra instancia con el mismo token (409)` → hay otra copia
  corriendo. Normal unos segundos en un despliegue; si sigue, busca la otra copia.
- `Falta variable requerida: ...` → te faltó cargar esa variable en el panel.
- `[FATAL]` → el proceso se cayó; el hosting lo reinicia solo.
- `Recibi SIGTERM, apagando en orden...` → el hosting lo está apagando (despliegue
  nuevo o reinicio). Es normal.

**Nunca** pegues logs completos en un chat o issue sin revisarlos: aunque el código
no imprime claves, revisa antes de compartir.

---

## 8. Volver a una versión anterior (rollback)

Si un despliegue nuevo se porta mal:

- **Railway**: pestaña **Deployments** → en un despliegue anterior que funcionaba,
  abre el menú **⋮** → **Rollback**. Railway vuelve a poner esa imagen.
- **Render**: pestaña **Events** (o **Deploys**) → en un despliegue anterior →
  **Rollback**.
- **Docker local**: vuelve al commit anterior y reconstruye:

  ```bash
  git checkout <commit-que-funcionaba>
  docker compose up -d --build
  ```

Después del rollback, confirma en `/healthz` que el `commit` es el que esperabas.

Ojo: el rollback devuelve el **código**, no las **variables**. Si el problema fue
una variable mal puesta, corrígela en el panel.

---

## 9. Qué hace el código cuando el hosting lo apaga

Cuando Railway, Render o Docker quieren detener el contenedor, le mandan la señal
`SIGTERM`. El bot entonces, en orden:

1. Marca `/healthz` como 503 (para que no le manden más trabajo).
2. Para el coaching financiero.
3. Deja de pedirle mensajes a Telegram y le confirma el último que recibió (así no
   se repiten mensajes al volver a arrancar).
4. Espera a que termine el mensaje que estaba procesando.
5. Cierra el servidor HTTP y la conexión a Firebase.
6. Sale con código 0.

Si algo se queda pegado más de 8 segundos, sale igual con código 1. Y si ocurre
un error que nadie atrapó (`unhandledRejection` o `uncaughtException`), lo registra
como `[FATAL]` y sale con código 1, para que el hosting lo reinicie limpio en vez de
dejarlo en un estado raro.

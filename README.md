# OpenHen

**OpenHen** (también lo llamamos *HenBot*) es un agente personal que vive en
Telegram. Tú le escribes, le mandas una foto o una nota de voz, y él piensa con
un modelo de lenguaje (LLM), usa herramientas si las necesita (buscar en
internet, leer una página, consultar GitHub, guardar una nota…) y te responde.
Todo lo que conversan queda guardado en **Firebase Realtime Database**, así que
recuerda el contexto entre mensajes.

Está escrito en **TypeScript** y corre en **Node.js 20**.

> **Nota rápida para aprender:** un *agente* es un programa que no solo
> responde texto, sino que puede decidir "necesito usar una herramienta",
> usarla, ver el resultado y seguir pensando hasta tener la respuesta final.
> Ese ciclo de pensar → actuar → observar es el corazón de OpenHen.

---

## Qué hace

### 1. Conversación por Telegram (texto, fotos y voz)

- **Texto:** le escribes y te responde.
- **Fotos:** le mandas una imagen (con o sin pie de foto) y la analiza. Esto
  funciona porque el modelo principal (vía OpenRouter) es multimodal: entiende
  imágenes además de texto.
- **Voz de entrada:** le mandas una nota de voz, el bot la transcribe con
  **Groq Whisper** (`whisper-large-v3`), te muestra la transcripción y la
  procesa como si fuera texto.
- **Voz de salida:** si le hablaste por voz, te contesta con una nota de voz
  generada con **ElevenLabs** (`eleven_multilingual_v2`). Si la síntesis
  falla, te responde en texto.
- **Lista blanca:** solo responde a los IDs de Telegram que pongas en
  `TELEGRAM_ALLOWED_USER_IDS`. A cualquier otra persona le dice "No autorizado".

### 2. El bucle del agente (`src/agent/loop.ts`)

Cada mensaje pasa por la clase `AgentLoop`:

1. Guarda tu mensaje en Firebase.
2. Trae los últimos 15 mensajes de la conversación como contexto.
3. Le pide al LLM que responda en JSON: o una respuesta final
   (`{"type":"final", ...}`) o una llamada a herramienta
   (`{"type":"tool_call", "tool": "...", "arguments": {...}}`).
4. Si pidió una herramienta, la ejecuta, le pasa el resultado al LLM y vuelve
   al paso 3. Repite máximo `MAX_AGENT_ITERATIONS` veces (por defecto 6, tope 12).
5. Guarda la respuesta final en Firebase y te la manda.

### 3. Herramientas del agente (`src/agent/tools.ts`)

Son las acciones que el LLM puede pedir. Hoy hay 22:

| Grupo | Herramienta | Qué hace |
|---|---|---|
| Internet | `web_search` | Busca en DuckDuckGo y devuelve hasta 10 resultados. |
| | `web_fetch` | Descarga una página HTTPS y extrae el texto. |
| | `http_get` | Hace un GET a una URL HTTPS y devuelve la respuesta cruda. |
| Código | `code_search` | Busca código y librerías en GitHub, npm y PyPI. |
| | `github_repo` | Busca repos o trae info, issues y commits de un repo (`owner/repo`). |
| Análisis | `data_analyze` | Resumen, conteo o llaves de datos JSON/CSV. |
| | `security_scan` | Revisión básica de cabeceras de un sitio o de dependencias. |
| | `monitor_system` | CPU, memoria y tiempo encendido del servidor. |
| Tareas | `task_delegation` | Registra una tarea en Firebase (`users/<id>/tasks`). |
| | `deploy_app` | Da instrucciones de despliegue para Railway, Render o Fly.io (no despliega nada). |
| | `notify_user` | Deja una notificación en Firebase (`users/<id>/notifications`). |
| | `get_current_time` | Fecha y hora en una zona horaria IANA (por ejemplo `America/Bogota`). |
| Memoria | `remember_note` | Guarda una nota con una llave. |
| | `recall_note` | Lee una nota por su llave. |
| | `list_notes` | Lista las notas recientes. |
| | `firebase_master` | Lee tus datos en Firebase (`users/<tu id>/...`). Escribir o borrar (`set`, `update`, `push`, `delete`) solo con `OPENHEN_UNSAFE_TOOLS=true`. |
| Archivos | `list_directory` | Lista una carpeta del espacio de trabajo. |
| | `search_files` | Busca archivos por nombre. |
| | `read_text_file` | Lee un archivo de texto (máx. 100 KB). |
| | `write_text_file` | Crea o reemplaza un archivo de texto. |
| | `append_text_file` | Agrega texto al final de un archivo. |
| Sistema | `execute_command` | Corre un comando permitido (ver "Seguridad"). |

Las herramientas de archivos solo trabajan dentro de la carpeta del proyecto y
**no pueden tocar archivos de credenciales** (`.env`, `service-account*.json`,
`*.pem`, etc.).

> **Google Workspace:** el prompt del agente menciona `gog`, una herramienta de
> línea de comandos externa para Drive, Gmail y Calendar. OpenHen **no la
> incluye**: solo la puede llamar con `execute_command` si tú la instalas en el
> servidor. La imagen de Docker no la trae.

### 4. Coach de ingresos (`src/coaching/moneyCoach.ts`)

`MoneyCoach` es un proceso que corre en segundo plano junto al bot:

- Arranca 2 minutos después de encender el bot y luego cada **4 horas**.
- Para cada usuario permitido, lee su perfil en `users/<id>/coachProfile`
  (habilidades, horas libres, temas que le gustan o que rechazó, nivel).
- Escoge un consejo de una base de oportunidades para generar ingresos por
  internet **sin invertir dinero** (freelance, contenido, microtareas,
  productos digitales, tutorías, etc.), lo personaliza con el LLM y lo manda
  por Telegram.
- Registra qué consejo mandó para no repetir y ajusta los puntajes según el
  interés del usuario.

### 5. Analizador de patrones (`src/learning/patternAnalyzer.ts`)

Es un aprendizaje sencillo, sin modelos extra:

- Después de cada respuesta, mira cómo estaba armada (lista numerada, viñetas,
  resumen al final…) y qué palabras clave tenía tu pregunta.
- Lo guarda como nota en Firebase con la llave `learned_pattern_<...>`.
- Cuando llega una pregunta parecida (por coincidencia de palabras clave), le
  agrega esos patrones al prompt del sistema para responder con el estilo que
  ya funcionó.

### 6. Memoria en Firebase (`src/memory/repository.ts`)

Todo vive bajo `users/<idDeTelegram>/` en Realtime Database:

| Ruta | Qué guarda |
|---|---|
| `messages` | El historial de la conversación (con índice por `createdAt`). |
| `notes` | Notas del agente y patrones aprendidos (índice por `updatedAt`). |
| `coachProfile` | Perfil del coach de ingresos. |
| `tasks` | Tareas registradas con `task_delegation`. |
| `notifications` | Avisos guardados con `notify_user`. |

Las reglas de `database.rules.json` cierran la base para lectura y escritura
desde clientes (`.read: false`, `.write: false`). El bot entra con una
**cuenta de servicio** de Firebase Admin, que se salta esas reglas; por eso
esa cuenta es la llave más delicada del proyecto.

---

## Arquitectura

```
  Tú (Telegram)
       │  texto / foto / nota de voz
       ▼
┌──────────────────────┐      voz ──► Groq Whisper (transcribe)
│  Bot (grammy)        │◄──── voz ─── ElevenLabs (habla)
│  src/telegram/bot.ts │
└─────────┬────────────┘
          ▼
┌──────────────────────┐   1° ──► OpenRouter (gemini-2.0-flash, ve imágenes)
│  AgentLoop           │──────►  LlmClient
│  src/agent/loop.ts   │   2° ──► Groq (llama-3.3-70b) solo si OpenRouter
└──┬────────────┬──────┘          responde "límite de uso" (rate limit)
   │            │
   │            ▼
   │   ┌──────────────────────┐
   │   │  Herramientas        │──► Internet (DuckDuckGo, GitHub, npm, PyPI)
   │   │  src/agent/tools.ts  │──► Archivos y comandos del servidor
   │   └──────────┬───────────┘
   ▼              ▼
┌──────────────────────────────┐
│  Firebase Realtime Database  │◄── MoneyCoach (cada 4 h, manda consejos
│  users/<id>/...              │    por Telegram)
└──────────────────────────────┘
```

Además, `src/index.ts` abre un servidor HTTP mínimo en `PORT` (por defecto
3000) que responde `OpenHen Bot is alive!`. Sirve para que el hosting sepa que
el bot está vivo (*health check*).

---

## Requisitos

- **Node.js 20 o más nuevo** y npm.
- Un **bot de Telegram** creado con [@BotFather](https://t.me/BotFather) y tu
  ID numérico de Telegram (te lo da, por ejemplo, @userinfobot).
- Una cuenta de **OpenRouter** con API key (modelo principal).
- Una cuenta de **Groq** con API key (modelo de respaldo y transcripción de voz).
- Un proyecto de **Firebase** con Realtime Database y una **cuenta de
  servicio** (JSON) con acceso a esa base.
- Opcional: una cuenta de **ElevenLabs** para que el bot responda con voz.

---

## Instalación local

```bash
git clone https://github.com/HenryStark866/OpenHen.git
cd OpenHen
npm ci                 # instala exactamente las versiones del package-lock
cp .env.example .env   # crea tu archivo de configuración local
```

Ahora abre `.env` y llena los valores. **`.env` nunca se sube al repo** (está
en `.gitignore`).

### Variables de entorno

| Variable | ¿Obligatoria? | Para qué sirve |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | Sí | Token que te da @BotFather. |
| `TELEGRAM_ALLOWED_USER_IDS` | Sí | IDs de Telegram permitidos, separados por coma. |
| `OPENROUTER_API_KEY` | No (recomendada) | Modelo principal y visión. Sin ella, Groq queda como único modelo: el bot responde, pero no ve imágenes. |
| `OPENROUTER_MODEL` | No | Modelo de OpenRouter. Por defecto `google/gemini-2.0-flash-001`. |
| `GROQ_API_KEY` | Sí | Modelo de respaldo (o principal si no hay OpenRouter) y transcripción de voz. |
| `GROQ_MODEL` | No | Modelo de respaldo. Por defecto `llama-3.3-70b-versatile`. |
| `FIREBASE_DATABASE_URL` | Sí | URL de tu Realtime Database. |
| `FIREBASE_SERVICE_ACCOUNT` | Sí* | El JSON completo de la cuenta de servicio, en una sola línea. |
| `MAX_AGENT_ITERATIONS` | No | Vueltas máximas del agente por mensaje (1 a 12, por defecto 6). |
| `OPENHEN_UNSAFE_TOOLS` | No | `true` deja correr **cualquier** comando. Déjalo en `false`. |
| `AUDIO_ENABLED` | No | `false` apaga la voz (entrada y salida). Por defecto `true`. |
| `GROQ_WHISPER_MODEL` | No | Modelo de transcripción de voz. Por defecto `whisper-large-v3`. |
| `ELEVENLABS_API_KEY` | No | Para responder con voz. |
| `ELEVENLABS_VOICE_ID` | No | ID de la voz de ElevenLabs. Si no lo pones, usa una voz por defecto. |
| `PORT` | No | Puerto del *health check* HTTP. Por defecto 3000. |

\* En tu computador también puedes poner el archivo `service-account.json` en
la raíz del proyecto en vez de la variable. Ese nombre ya está en
`.gitignore`, pero la variable de entorno es la forma recomendada.

### Revisar que todo esté bien

Antes de arrancar puedes correr el verificador. Te dice qué variables faltan y
si el JSON de Firebase es válido, **sin imprimir ningún valor secreto**:

```bash
npx tsx scripts/verificar-entorno.ts
```

---

## Scripts

| Comando | Qué hace |
|---|---|
| `npm run dev` | Corre el bot directo desde TypeScript con `tsx` (ideal para desarrollar). |
| `npm run build` | Compila TypeScript a JavaScript en la carpeta `dist/`. |
| `npm start` | Corre la versión compilada (`node dist/index.js`). Es lo que usa producción. |

Para probar: arranca con `npm run dev`, abre tu bot en Telegram y mándale
`/start`.

---

## Estructura del proyecto

```
OpenHen/
├── src/
│   ├── index.ts                 # Punto de entrada: arma todo y arranca
│   ├── config/env.ts            # Lee y valida las variables de entorno
│   ├── telegram/bot.ts          # Bot de Telegram: texto, fotos, voz, lista blanca
│   ├── agent/
│   │   ├── loop.ts              # Bucle del agente y prompt del sistema
│   │   ├── tools.ts             # Las 22 herramientas y sus reglas de seguridad
│   │   └── firebase_tool.ts     # Herramienta firebase_master
│   ├── llm/
│   │   ├── client.ts            # Proveedor principal + respaldo
│   │   ├── types.ts
│   │   └── providers/           # openrouter, groq, groq-whisper, elevenlabs
│   ├── memory/repository.ts     # Mensajes y notas en Firebase
│   ├── db/firebase.ts           # Conexión con Firebase Admin
│   ├── coaching/moneyCoach.ts   # Coach de ingresos (cada 4 horas)
│   ├── learning/patternAnalyzer.ts  # Aprende el estilo de las respuestas
│   └── utils/                   # Logger, medición de rendimiento, utilidades
├── scripts/
│   └── verificar-entorno.ts     # Chequeo antes de desplegar
├── docs/
│   ├── SEGURIDAD.md             # Incidente de claves y reglas de seguridad
│   └── DESPLIEGUE.md            # Cómo desplegar
├── database.rules.json          # Reglas de Realtime Database
├── firebase.json / .firebaserc  # Configuración de Firebase CLI para publicar las reglas
├── Dockerfile / docker-compose.yml / render.yaml
├── .env.example                 # Plantilla de variables (sin valores)
└── .github/workflows/           # CI: Gitleaks + compilación
```

### Publicar las reglas de la base de datos

Si cambias `database.rules.json`, se publican con Firebase CLI:

```bash
npx firebase-tools deploy --only database
```

`firebase.json` le dice a la CLI qué archivo de reglas usar y `.firebaserc`
qué proyecto de Firebase es el de por defecto.

---

## Seguridad

Lee **[docs/SEGURIDAD.md](docs/SEGURIDAD.md)**. Ahí está qué claves hay que
rotar y por qué. En resumen:

- **Nunca** pongas claves en archivos del repo. Van en `.env` (local) o en las
  variables de entorno del hosting.
- Deja `OPENHEN_UNSAFE_TOOLS=false` en producción. En modo seguro:
  - `execute_command` solo acepta `node`, `npm`, `git`, `gh` y `gog`, sin
    shell, sin `; & | < > $` y sin código en línea (`node -e`). `npx` y `n8n`
    quedan para el modo inseguro (`npx` descarga y corre cualquier paquete).
  - `git` solo lee: `status`, `log`, `diff`, `show` y `branch` para listar.
    `add`, `commit` y `push` necesitan el modo inseguro.
  - `firebase_master` solo lee, y solo dentro de `users/<tu id>/`. Escribir o
    borrar necesita el modo inseguro, y aun así no puede salir de tu carpeta.
  - Las herramientas de archivos siguen los enlaces simbólicos: un enlace
    dentro del proyecto no puede apuntar afuera ni a un archivo de claves.
- Ojo: aun en modo seguro el agente puede escribir un archivo `.js` y correrlo
  con `node`, o cambiar `package.json` y correr `npm run`. Como el agente lee
  páginas web, una página maliciosa podría intentar darle instrucciones
  (*prompt injection*). Tenlo presente antes de darle más poder.
- Cada PR pasa por **Gitleaks** (busca claves) y por la compilación.

---

## Despliegue

Las instrucciones para ponerlo en la nube están en
**[docs/DESPLIEGUE.md](docs/DESPLIEGUE.md)**.

---

## Licencia

El archivo `LICENSE` actual vino copiado de otro proyecto y tiene el nombre de
otro autor. Falta decidir y poner la licencia propia de OpenHen.

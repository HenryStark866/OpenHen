# syntax=docker/dockerfile:1
# OpenHen: imagen de produccion en dos etapas.
#   1) build:   instala todo (incluye TypeScript) y compila a dist/
#   2) runtime: solo dependencias de produccion + dist, usuario sin privilegios

# ── Etapa 1: compilar ────────────────────────────────────────────────────────
FROM node:20-slim AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ── Etapa 2: ejecutar ────────────────────────────────────────────────────────
FROM node:20-slim AS runtime

# ca-certificates para las llamadas HTTPS a las APIs. No hace falta ffmpeg: las
# notas de voz (OGG) van directo a Whisper y ElevenLabs devuelve el audio listo.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    PORT=3000
WORKDIR /app

# Solo dependencias de produccion (sin TypeScript, tsx, @types)
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/dist ./dist

# El usuario "node" ya existe en la imagen oficial. Solo le damos la carpeta
# /app (no lo de adentro): puede crear archivos de trabajo, pero no puede
# modificar el codigo compilado ni node_modules, que siguen siendo de root.
RUN chown node:node /app
USER node

EXPOSE 3000

# Se usa node (no curl) para no instalar curl en la imagen.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# node directo (no npm start) para que el proceso reciba SIGTERM y apague en orden
CMD ["node", "dist/index.js"]

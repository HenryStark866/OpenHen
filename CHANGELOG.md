# Cambios de OpenHen

Aquí se anotan los cambios importantes del proyecto, del más nuevo al más
viejo. La idea viene de [Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/):
cada versión agrupa lo **agregado**, lo **cambiado**, lo **quitado** y lo que
toca **seguridad**.

## [Sin publicar]

### Seguridad
- Se borraron del repo `railway_env.txt` y `firebase_sa_compact.txt`, que
  tenían claves reales. Siguen en el historial de Git, así que hay que
  **rotar todas las claves**; la lista está en `docs/SEGURIDAD.md`.
- `.gitignore` ahora bloquea archivos de credenciales (`.env.*`,
  `*_env.txt`, `firebase_sa*`, `service-account*.json`, `*.pem`, `*.key`).
- `execute_command` ya no pasa por una shell en Linux y rechaza
  `; & | < > $` y comillas invertidas.
- En modo seguro se bloquea ejecutar código en línea (`node -e`, `node -p` y
  similares).
- Las herramientas de archivos no pueden leer, escribir ni listar archivos de
  credenciales.
- El bot avisa en el log al arrancar si `OPENHEN_UNSAFE_TOOLS=true`.
- CI nuevo: cada PR pasa por Gitleaks (busca claves) y por la compilación de
  TypeScript.
- El verificador de entorno ya no imprime el comienzo de cada clave y ahora
  marca como advertencia tener `OPENHEN_UNSAFE_TOOLS=true` (antes lo mostraba
  como si estuviera bien).

### Agregado
- `.env.example` con todas las variables, sin valores.
- `docs/SEGURIDAD.md` con lo que pasó y la lista para rotar claves.
- `README.md` propio de OpenHen: qué hace, herramientas del agente,
  arquitectura, instalación, variables y estructura.
- Este `CHANGELOG.md`.

### Cambiado
- `verify.ts` se movió a `scripts/verificar-entorno.ts`.

### Quitado
- `README.md`, `CHANGELOG.md`, `SKILL.md` y `SKILLn8n.md` que venían de otros
  proyectos (gogcli y n8n) y no describían OpenHen.
- Archivos de prueba y depuración sueltos en la raíz: `debug-agent.ts`,
  `list-voices.ts`, `test-eleven.ts`, `test-firebase.ts`, `voices.txt`,
  `start-bot.bat` e `index.html`.
- Logs que estaban subidos al repo (`bot.log`, `openhen.log`).

import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { executeTool, isSensitivePath, parseCommand, type ToolExecutionContext } from "../src/agent/tools.js";
import { resolveUserDbPath } from "../src/agent/firebase_tool.js";
import type { MemoryRepository } from "../src/memory/repository.js";

// Las herramientas de archivos y comandos no tocan la memoria; un objeto vacio basta.
const fakeMemory = {} as MemoryRepository;

let baseDir: string;
let workspace: string;

function ctx(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return { userId: 1, memory: fakeMemory, workspaceRoot: workspace, unsafeTools: false, ...overrides };
}

beforeAll(async () => {
  baseDir = await mkdtemp(path.join(os.tmpdir(), "openhen-pruebas-"));
  workspace = path.join(baseDir, "ws");
  await mkdir(path.join(workspace, "docs"), { recursive: true });
  await writeFile(path.join(workspace, "docs", "nota.txt"), "hola mundo", "utf8");
  // Archivos con credenciales FALSAS, solo para comprobar que el agente no los abre.
  await writeFile(path.join(workspace, ".env"), "VARIABLE_FALSA=no-es-real\n", "utf8");
  await writeFile(path.join(workspace, ".env.example"), "VARIABLE_FALSA=\n", "utf8");
  await writeFile(path.join(workspace, "service-account.json"), "{\"fake\":true}", "utf8");
  await writeFile(path.join(baseDir, "fuera.txt"), "secreto de fuera", "utf8");
  await mkdir(path.join(baseDir, "ws-vecino"), { recursive: true });
  await writeFile(path.join(baseDir, "ws-vecino", "x.txt"), "vecino", "utf8");
});

afterAll(async () => {
  await rm(baseDir, { recursive: true, force: true });
});

describe("parseCommand", () => {
  it("separa argumentos y respeta comillas dobles y simples", () => {
    expect(parseCommand(`git commit -m "mensaje con espacios" --author 'A B'`)).toEqual([
      "git",
      "commit",
      "-m",
      "mensaje con espacios",
      "--author",
      "A B",
    ]);
  });

  it("devuelve null para texto vacio o solo espacios", () => {
    expect(parseCommand("")).toBeNull();
    expect(parseCommand("   ")).toBeNull();
  });

  it("rechaza comandos de mas de 300 caracteres", () => {
    expect(parseCommand(`node ${"a".repeat(300)}`)).toBeNull();
  });

  it.each([
    "git status; rm -rf /",
    "git status && whoami",
    "git status || whoami",
    "git log | cat",
    "node app.js > salida.txt",
    "node app.js < entrada.txt",
    "echo `whoami`",
    "echo $(whoami)",
    "echo $HOME",
    "git status\nwhoami",
    `node "a;b"`,
    `node 'a|b'`,
    "npm run build &",
  ])("rechaza metacaracteres de shell: %j", (command) => {
    expect(parseCommand(command)).toBeNull();
  });
});

describe("isSensitivePath", () => {
  it.each([
    ".env",
    ".ENV",
    ".env.local",
    ".env.production",
    "config/.env",
    "service-account.json",
    "service-account-prod.json",
    "client_secret_123.json",
    "firebase_sa.json",
    "railway_env.txt",
    "llave.pem",
    "privada.key",
    "certificado.p12",
    "certificado.pfx",
  ])("marca como sensible %s", (target) => {
    expect(isSensitivePath(target)).toBe(true);
  });

  it.each([".env.example", "README.md", "src/index.ts", "package.json", "environment.ts", "keys.txt"])(
    "no marca como sensible %s",
    (target) => {
      expect(isSensitivePath(target)).toBe(false);
    },
  );
});

describe("execute_command en modo seguro", () => {
  async function run(command: string, overrides: Partial<ToolExecutionContext> = {}) {
    return executeTool("execute_command", ctx(overrides), { command });
  }

  it("exige un comando no vacio", async () => {
    expect(await run("  ")).toEqual({ ok: false, error: "Debes enviar command no vacio." });
  });

  it.each([
    "rm -rf /",
    "curl https://example.com",
    "bash -c ls",
    "sh",
    "python3 -c print(1)",
    "cat .env",
    // npx descarga y corre cualquier paquete, y `npx -c` abre una shell
    `npx -e "1"`,
    "npx cowsay hola",
    `npx -c "whoami"`,
    "n8n execute --file flujo.json",
  ])(
    "bloquea el binario fuera de la lista: %s",
    async (command) => {
      const result = await run(command);
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/^Binario no permitido: /);
    },
  );

  it.each([
    "git config user.email x",
    "git remote add o https://example.com",
    "git clone https://example.com",
    "git -c core.pager=cat log",
    "git",
    // En modo seguro git solo lee
    "git add .",
    `git commit -m "mensaje"`,
    "git push origin master",
    "git push --force",
    "git checkout -- .",
    "git reset --hard",
  ])(
    "bloquea el subcomando git no permitido: %s",
    async (command) => {
      const result = await run(command);
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/^Subcomando git no permitido/);
    },
  );

  it.each([
    `node -e "console.log(1)"`,
    `node --eval "console.log(1)"`,
    `node -p "1+1"`,
    `node --print "1+1"`,
    "node -r ./hook.js app.js",
    "node --require ./hook.js app.js",
    "node --import ./hook.js app.js",
    `node --eval=console.log(1)`,
    `node --print=1`,
    "node --require=./hook.js app.js",
    "node --import=./hook.js app.js",
    `node -pe "1+1"`,
  ])("bloquea codigo en linea: %s", async (command) => {
    expect(await run(command)).toEqual({ ok: false, error: "Ejecutar codigo en linea no esta permitido." });
  });

  it.each(["node --version; whoami", "git status && whoami", "npm run build | cat", "node $(whoami)"])(
    "rechaza metacaracteres antes de ejecutar: %s",
    async (command) => {
      expect(await run(command)).toEqual({ ok: false, error: "Comando invalido." });
    },
  );

  it.each([
    "git branch nueva-rama",
    "git branch -d vieja",
    "git branch -D vieja",
    "git branch -m a b",
    "git branch --delete vieja",
    "git branch -u origin/master",
    "git diff --output=salida.patch",
    "git log --output salida.txt",
    "git diff --ext-diff",
  ])("bloquea git que modifica algo aunque el subcomando sea de lectura: %s", async (command) => {
    const result = await run(command);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/modo seguro/);
  });

  it.each([
    "git status",
    "git log --oneline -5",
    "git diff HEAD~1",
    "git show HEAD",
    "git branch",
    "git branch -a",
    "git branch -vv --sort=-committerdate",
    "git branch --contains HEAD",
    "git branch --merged=master",
    "git branch --show-current",
  ])("permite git de solo lectura: %s", async (command) => {
    const result = await run(command);
    // Puede fallar al correr (el workspace de prueba no es un repo), pero no por permisos.
    expect(result.error ?? "").not.toMatch(/no permitid|modo seguro/);
  });

  it("con unsafeTools activado git no pasa por la lista de solo lectura", async () => {
    expect((await run("git --version")).error).toMatch(/^Subcomando git no permitido/);
    const result = await run("git --version", { unsafeTools: true });
    expect(result.ok).toBe(true);
    expect((result.data as { stdout: string }).stdout).toMatch(/^git version/);
  });

  it("los metacaracteres se rechazan tambien en modo inseguro", async () => {
    expect(await run("node --version; whoami", { unsafeTools: true })).toEqual({ ok: false, error: "Comando invalido." });
  });

  it("ejecuta un binario permitido sin shell y devuelve su salida", async () => {
    const result = await run("node --version");
    expect(result.ok).toBe(true);
    const data = result.data as { exitCode: number; stdout: string };
    expect(data.exitCode).toBe(0);
    expect(data.stdout).toBe(process.version);
  });

  it("con unsafeTools activado ya no aplica la lista de binarios", async () => {
    const result = await run(`node -e "process.stdout.write('ok')"`, { unsafeTools: true });
    expect(result.ok).toBe(true);
    expect((result.data as { stdout: string }).stdout).toBe("ok");
  });
});

describe("herramientas de archivos", () => {
  it("escribe y vuelve a leer un archivo, creando carpetas intermedias", async () => {
    const write = await executeTool("write_text_file", ctx(), { path: "salida/sub/a.txt", content: "contenido" });
    expect(write).toEqual({ ok: true, data: { path: path.join("salida", "sub", "a.txt"), bytes: 9 } });

    const read = await executeTool("read_text_file", ctx(), { path: "salida/sub/a.txt" });
    expect(read.ok).toBe(true);
    expect(read.data).toMatchObject({ content: "contenido", bytes: 9 });
  });

  it("append_text_file agrega al final", async () => {
    await executeTool("write_text_file", ctx(), { path: "log.txt", content: "a" });
    await executeTool("append_text_file", ctx(), { path: "log.txt", content: "b" });
    expect(await readFile(path.join(workspace, "log.txt"), "utf8")).toBe("ab");
  });

  it("lee un archivo existente del workspace", async () => {
    const result = await executeTool("read_text_file", ctx(), { path: "docs/nota.txt" });
    expect(result).toMatchObject({ ok: true, data: { content: "hola mundo" } });
  });

  it("lee .env.example, que no tiene claves", async () => {
    const result = await executeTool("read_text_file", ctx(), { path: ".env.example" });
    expect(result.ok).toBe(true);
  });

  it.each([".env", "./.env", "docs/../.env", "service-account.json"])("bloquea la lectura de %s", async (target) => {
    const result = await executeTool("read_text_file", ctx(), { path: target });
    expect(result).toEqual({ ok: false, error: "Archivo con credenciales: acceso bloqueado." });
  });

  it.each([".env", "config/.env.production", "service-account.json", "llave.pem"])(
    "bloquea la escritura de %s y no crea el archivo",
    async (target) => {
      const result = await executeTool("write_text_file", ctx(), { path: target, content: "x" });
      expect(result).toEqual({ ok: false, error: "Archivo con credenciales: acceso bloqueado." });
    },
  );

  it("no sobrescribe el .env existente", async () => {
    await executeTool("write_text_file", ctx(), { path: ".env", content: "pisado" });
    await executeTool("append_text_file", ctx(), { path: ".env", content: "pisado" });
    expect(await readFile(path.join(workspace, ".env"), "utf8")).toBe("VARIABLE_FALSA=no-es-real\n");
    expect(existsSync(path.join(workspace, "config", ".env.production"))).toBe(false);
  });

  it.each(["../fuera.txt", "docs/../../fuera.txt", "../ws-vecino/x.txt"])(
    "rechaza la ruta que sale del workspace: %s",
    async (target) => {
      const result = await executeTool("read_text_file", ctx(), { path: target });
      expect(result).toEqual({ ok: false, error: "Ruta fuera del workspace no permitida." });
    },
  );

  it("rechaza rutas absolutas fuera del workspace", async () => {
    const result = await executeTool("read_text_file", ctx(), { path: path.join(baseDir, "fuera.txt") });
    expect(result).toEqual({ ok: false, error: "Ruta fuera del workspace no permitida." });
  });

  it("rechaza escribir fuera del workspace y no crea el archivo", async () => {
    const result = await executeTool("write_text_file", ctx(), { path: "../creado.txt", content: "x" });
    expect(result).toEqual({ ok: false, error: "Ruta fuera del workspace no permitida." });
    expect(existsSync(path.join(baseDir, "creado.txt"))).toBe(false);
  });

  it("list_directory lista la raiz por defecto", async () => {
    const result = await executeTool("list_directory", ctx(), {});
    expect(result.ok).toBe(true);
    const data = result.data as { path: string; items: Array<{ name: string; type: string }> };
    expect(data.path).toBe(".");
    expect(data.items).toContainEqual({ name: "docs", type: "dir" });
  });

  it("list_directory rechaza ../", async () => {
    const result = await executeTool("list_directory", ctx(), { path: "../" });
    expect(result).toEqual({ ok: false, error: "Ruta fuera del workspace no permitida." });
  });

  it("read_text_file rechaza carpetas", async () => {
    const result = await executeTool("read_text_file", ctx(), { path: "docs" });
    expect(result).toEqual({ ok: false, error: "El path no es un archivo." });
  });

  it("read_text_file rechaza archivos de mas de 100 KB", async () => {
    await writeFile(path.join(workspace, "grande.txt"), "x".repeat(100_001), "utf8");
    const result = await executeTool("read_text_file", ctx(), { path: "grande.txt" });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/^Archivo demasiado grande/);
  });

  it("write_text_file rechaza contenido de mas de 100 KB", async () => {
    const result = await executeTool("write_text_file", ctx(), { path: "x.txt", content: "x".repeat(100_001) });
    expect(result).toEqual({ ok: false, error: "Contenido demasiado grande." });
  });

  it("search_files no devuelve archivos con credenciales", async () => {
    const result = await executeTool("search_files", ctx(), { query: "env" });
    expect(result.ok).toBe(true);
    const matches = (result.data as { matches: string[] }).matches;
    expect(matches.some((m) => path.basename(m) === ".env")).toBe(false);
  });

  it("search_files no busca fuera del workspace", async () => {
    const result = await executeTool("search_files", ctx(), { query: "fuera", path: ".." });
    expect(result.ok).toBe(false);
  });
});

describe("herramientas de archivos con enlaces simbolicos", () => {
  beforeAll(async () => {
    // Enlaces dentro del workspace que apuntan afuera o a archivos con claves.
    await symlink(path.join(baseDir, "fuera.txt"), path.join(workspace, "enlace-fuera.txt"));
    await symlink(path.join(baseDir, "ws-vecino"), path.join(workspace, "carpeta-fuera"));
    await symlink(path.join(workspace, ".env"), path.join(workspace, "inocente.txt"));
    await symlink(path.join(baseDir, "no-existe-todavia.txt"), path.join(workspace, "enlace-roto.txt"));
    await symlink(path.join(workspace, "docs"), path.join(workspace, "docs-enlace"));
  });

  it("no lee un archivo de fuera a traves de un enlace", async () => {
    const result = await executeTool("read_text_file", ctx(), { path: "enlace-fuera.txt" });
    expect(result).toEqual({ ok: false, error: "Ruta fuera del workspace no permitida." });
  });

  it("no lista una carpeta de fuera a traves de un enlace", async () => {
    const result = await executeTool("list_directory", ctx(), { path: "carpeta-fuera" });
    expect(result).toEqual({ ok: false, error: "Ruta fuera del workspace no permitida." });
  });

  it("no lee un archivo dentro de una carpeta enlazada de fuera", async () => {
    const result = await executeTool("read_text_file", ctx(), { path: "carpeta-fuera/x.txt" });
    expect(result).toEqual({ ok: false, error: "Ruta fuera del workspace no permitida." });
  });

  it("no escribe en una carpeta enlazada de fuera", async () => {
    const result = await executeTool("write_text_file", ctx(), { path: "carpeta-fuera/nuevo.txt", content: "x" });
    expect(result.ok).toBe(false);
    expect(existsSync(path.join(baseDir, "ws-vecino", "nuevo.txt"))).toBe(false);
  });

  it("no lee un archivo con credenciales escondido tras un enlace con nombre inocente", async () => {
    const result = await executeTool("read_text_file", ctx(), { path: "inocente.txt" });
    expect(result).toEqual({ ok: false, error: "Archivo con credenciales: acceso bloqueado." });
  });

  it("no escribe a traves de un enlace roto que apunta afuera", async () => {
    const result = await executeTool("write_text_file", ctx(), { path: "enlace-roto.txt", content: "x" });
    expect(result).toEqual({ ok: false, error: "Ruta fuera del workspace no permitida." });
    expect(existsSync(path.join(baseDir, "no-existe-todavia.txt"))).toBe(false);
  });

  it("si permite enlaces que apuntan dentro del workspace", async () => {
    const result = await executeTool("read_text_file", ctx(), { path: "docs-enlace/nota.txt" });
    expect(result).toMatchObject({ ok: true, data: { content: "hola mundo", path: path.join("docs", "nota.txt") } });
  });

  it("en Linux distingue mayusculas: la ruta de un vecino con otro caso no se confunde", async () => {
    if (process.platform === "win32") return;
    const result = await executeTool("read_text_file", ctx(), { path: path.join("..", "WS", "docs", "nota.txt") });
    expect(result).toEqual({ ok: false, error: "Ruta fuera del workspace no permitida." });
  });
});

/** Base de datos falsa: guarda en un objeto cada operacion que recibe por ruta. */
function fakeFirebase(initial: Record<string, unknown> = {}) {
  const store = new Map<string, unknown>(Object.entries(initial));
  const calls: Array<{ op: string; path: string; data?: unknown }> = [];
  const db = {
    ref(refPath: string) {
      return {
        async once() {
          calls.push({ op: "get", path: refPath });
          return { val: () => store.get(refPath) ?? null };
        },
        async set(data: unknown) {
          calls.push({ op: "set", path: refPath, data });
          store.set(refPath, data);
        },
        async update(data: unknown) {
          calls.push({ op: "update", path: refPath, data });
        },
        async push(data: unknown) {
          calls.push({ op: "push", path: refPath, data });
          return { key: "nueva-llave" };
        },
        async remove() {
          calls.push({ op: "delete", path: refPath });
          store.delete(refPath);
        },
      };
    },
  };
  const memory = { firebaseRef: db } as unknown as MemoryRepository;
  return { memory, calls, store };
}

describe("resolveUserDbPath", () => {
  it.each([
    ["notes", "users/42/notes"],
    ["/notes/x/", "users/42/notes/x"],
    ["users/42/notes", "users/42/notes"],
    ["/users/42", "users/42"],
    ["tasks/abc-123", "users/42/tasks/abc-123"],
  ])("confina %j a la carpeta del usuario", (input, expected) => {
    expect(resolveUserDbPath(42, input)).toEqual({ path: expected });
  });

  it.each(["users", "users/7/notes", "/users/7", "users/420/notes", "users//42"])(
    "rechaza datos de otros usuarios o la raiz de users: %j",
    (input) => {
      expect(resolveUserDbPath(42, input)).toHaveProperty("error");
    },
  );

  it.each(["notes/../../7", "..", "notes/./x", "notes//x", "a.b", "a$b", "a#b", "a[0]", "a\\b"])(
    "rechaza segmentos vacios, '.', '..' y caracteres invalidos: %j",
    (input) => {
      expect(resolveUserDbPath(42, input)).toHaveProperty("error");
    },
  );

  it("rechaza un usuario invalido", () => {
    expect(resolveUserDbPath(0, "notes")).toHaveProperty("error");
  });
});

describe("firebase_master", () => {
  it("en modo seguro lee los datos del propio usuario", async () => {
    const { memory, calls } = fakeFirebase({ "users/1/notes": { a: 1 } });
    const result = await executeTool("firebase_master", ctx({ memory }), { operation: "get", path: "notes" });
    expect(result).toEqual({ ok: true, data: { a: 1 } });
    expect(calls).toEqual([{ op: "get", path: "users/1/notes" }]);
  });

  it("acepta la ruta completa del propio usuario", async () => {
    const { memory, calls } = fakeFirebase();
    await executeTool("firebase_master", ctx({ memory }), { op: "get", path: "/users/1/coachProfile" });
    expect(calls[0]?.path).toBe("users/1/coachProfile");
  });

  it("no lee datos de otro usuario ni la raiz de la base", async () => {
    const { memory, calls } = fakeFirebase();
    for (const p of ["users/2/messages", "users", "users/2"]) {
      const result = await executeTool("firebase_master", ctx({ memory }), { operation: "get", path: p });
      expect(result.ok).toBe(false);
    }
    expect(calls).toEqual([]);
    // "/" no es la raiz de la base: es la carpeta del propio usuario.
    await executeTool("firebase_master", ctx({ memory }), { operation: "get", path: "/" });
    expect(calls).toEqual([{ op: "get", path: "users/1" }]);
  });

  it("no acepta '..' para salir de la carpeta", async () => {
    const { memory, calls } = fakeFirebase();
    const result = await executeTool("firebase_master", ctx({ memory }), { operation: "get", path: "notes/../../2" });
    expect(result.ok).toBe(false);
    expect(calls).toEqual([]);
  });

  it.each(["set", "update", "push", "delete"])("en modo seguro rechaza '%s'", async (operation) => {
    const { memory, calls } = fakeFirebase();
    const result = await executeTool("firebase_master", ctx({ memory }), { operation, path: "notes/x", data: { a: 1 } });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/OPENHEN_UNSAFE_TOOLS=true/);
    expect(calls).toEqual([]);
  });

  it("con unsafeTools escribe y borra dentro de la carpeta del usuario", async () => {
    const { memory, calls } = fakeFirebase();
    const unsafe = ctx({ memory, unsafeTools: true });
    expect((await executeTool("firebase_master", unsafe, { operation: "set", path: "notes/x", data: "v" })).ok).toBe(true);
    expect((await executeTool("firebase_master", unsafe, { operation: "push", path: "tasks", data: { t: 1 } })).ok).toBe(true);
    expect((await executeTool("firebase_master", unsafe, { operation: "update", path: "notes", data: { y: 2 } })).ok).toBe(true);
    expect((await executeTool("firebase_master", unsafe, { operation: "delete", path: "notes/x" })).ok).toBe(true);
    expect(calls.map((c) => `${c.op} ${c.path}`)).toEqual([
      "set users/1/notes/x",
      "push users/1/tasks",
      "update users/1/notes",
      "delete users/1/notes/x",
    ]);
  });

  it("aun con unsafeTools no escribe en otro usuario", async () => {
    const { memory, calls } = fakeFirebase();
    const result = await executeTool("firebase_master", ctx({ memory, unsafeTools: true }), {
      operation: "set",
      path: "users/2/notes",
      data: "x",
    });
    expect(result.ok).toBe(false);
    expect(calls).toEqual([]);
  });

  it("aun con unsafeTools no borra ni reemplaza toda la carpeta del usuario", async () => {
    const { memory, calls } = fakeFirebase();
    for (const operation of ["delete", "set"]) {
      const result = await executeTool("firebase_master", ctx({ memory, unsafeTools: true }), { operation, path: "users/1" });
      expect(result.ok).toBe(false);
    }
    expect(calls).toEqual([]);
  });

  it("update no acepta llaves que intenten salir de la carpeta", async () => {
    const { memory, calls } = fakeFirebase();
    const result = await executeTool("firebase_master", ctx({ memory, unsafeTools: true }), {
      operation: "update",
      path: "notes",
      data: { "../../2/notes": "x" },
    });
    expect(result).toEqual({ ok: false, error: "Llave invalida en 'data': '../../2/notes'." });
    expect(calls).toEqual([]);
  });

  it("rechaza operaciones desconocidas", async () => {
    const { memory } = fakeFirebase();
    const result = await executeTool("firebase_master", ctx({ memory }), { operation: "drop", path: "notes" });
    expect(result.ok).toBe(false);
  });
});

describe("executeTool", () => {
  it("responde con error si la herramienta no existe", async () => {
    expect(await executeTool("no_existe", ctx(), {})).toEqual({ ok: false, error: "La herramienta 'no_existe' no existe." });
  });
});

import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { executeTool, isSensitivePath, parseCommand, type ToolExecutionContext } from "../src/agent/tools.js";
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

  it.each(["rm -rf /", "curl https://example.com", "bash -c ls", "sh", "python3 -c print(1)", "cat .env"])(
    "bloquea el binario fuera de la lista: %s",
    async (command) => {
      const result = await run(command);
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/^Binario no permitido: /);
    },
  );

  it.each(["git config user.email x", "git remote add o https://example.com", "git clone https://example.com", "git -c core.pager=cat log", "git"])(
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
    `npx -e "1"`,
  ])("bloquea codigo en linea: %s", async (command) => {
    expect(await run(command)).toEqual({ ok: false, error: "Ejecutar codigo en linea no esta permitido." });
  });

  it.each(["node --version; whoami", "git status && whoami", "npm run build | cat", "node $(whoami)"])(
    "rechaza metacaracteres antes de ejecutar: %s",
    async (command) => {
      expect(await run(command)).toEqual({ ok: false, error: "Comando invalido." });
    },
  );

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

describe("executeTool", () => {
  it("responde con error si la herramienta no existe", async () => {
    expect(await executeTool("no_existe", ctx(), {})).toEqual({ ok: false, error: "La herramienta 'no_existe' no existe." });
  });
});

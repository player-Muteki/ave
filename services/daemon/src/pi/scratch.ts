import { readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep, posix } from "node:path";
import {
  createBashToolDefinition, createEditToolDefinition, createReadToolDefinition, createWriteToolDefinition,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Bash, InMemoryFs } from "just-bash";
import { editorFailure } from "@ave/contracts";

const denied = () => editorFailure("PERMISSION_DENIED", "Pi 只能操作分支内的临时脚本和文本，禁止访问原片、凭据与工程文件");
const protectedFile = /(?:\.(?:fcproj|ave)(?:$|[./\\\s'"])|(?:^|[/\\])(?:\.pi|\.ssh|\.env|auth\.json|credentials|originals|cas|projects|media)(?:$|[/\\]))/i;
export const scratchRoot = "/work";
export const skillPath = (name: string) => "/skills/" + name + "/SKILL.md";

function virtualFiles(initializing: () => boolean) {
  const fs = new InMemoryFs({}, { maxTotalBytes: 32 << 20 });
  fs.mkdirSync(scratchRoot, { recursive: true });
  // No host mounts, environment forwarding, native shell or network. Interposed
  // mutations see the final, expanded paths even after $(), pipes and redirects.
  const mutations = new Set(["writeFile", "writeFileSync", "appendFile", "createExclusive", "mkdir",
    "mkdirSync", "rm", "cp", "mv", "chmod", "utimes"]);
  return new Proxy(fs, {
    get(target, name) {
      const method = Reflect.get(target, name);
      if (typeof method !== "function") return method;
      if (initializing()) return method.bind(target);
      if (name === "symlink" || name === "link") return denied;
      if (!mutations.has(String(name))) return method.bind(target);
      return (...args: unknown[]) => {
        const paths = name === "cp" || name === "mv" ? args.slice(0, 2) : args.slice(0, 1);
        for (const path of paths) {
          if (typeof path !== "string") return denied();
          const p = posix.resolve(scratchRoot, path);
          if (protectedFile.test(p) || !(p === scratchRoot || p.startsWith("/work/") || p.startsWith("/tmp/") || p === "/dev/null"))
            return denied();
        }
        return method.apply(target, args);
      };
    },
  });
}

export class Scratch {
  private initializing = true;
  private readonly fs = virtualFiles(() => this.initializing);
  private readonly shell = new Bash({
    fs: this.fs, cwd: scratchRoot, env: { HOME: scratchRoot }, javascript: true, executionLimitProfile: "hardened",
    executionLimits: { maxOutputSize: 2 << 20, maxExecutionTimeMs: 30_000, maxJsTimeoutMs: 10_000 },
  });

  private readonly cwd = resolve(scratchRoot);
  private readonly skills = new Map<string, string>();

  constructor(files: readonly string[]) {
    for (const file of files) this.skills.set(resolve(skillPath(basename(dirname(file)))), file);
    this.initializing = false;
  }

  private path(file: string) {
    const local = relative(this.cwd, file);
    if (local === ".." || local.startsWith(".." + sep) || isAbsolute(local) || protectedFile.test(local) ||
        local.includes("\0") || local.includes(":")) return denied();
    return posix.join(scratchRoot, ...local.split(sep));
  }

  check(tool: string, input: unknown) {
    if (!input || typeof input !== "object") return denied();
    if (tool === "bash" && (!("command" in input) || typeof input.command !== "string" || /\.(?:fcproj|ave)\b/i.test(input.command))) return denied();
    if (tool !== "read" && tool !== "write" && tool !== "edit") return;
    if (!("path" in input) || typeof input.path !== "string" || /^@?~/.test(input.path)) return denied();
    const absolute = resolve(this.cwd, input.path.replace(/^@/, ""));
    if (tool === "read" && this.skills.has(absolute)) return;
    this.path(absolute);
  }

  private workFile(name: string) {
    if (!name || isAbsolute(name) || name.includes("\\") || name.includes(":") ||
        posix.normalize(name) !== name || name.startsWith("../") || name === ".." || name === ".") return denied();
    return this.path(resolve(this.cwd, name));
  }

  async json(name: string): Promise<unknown> {
    const path = this.workFile(name);
    const stat = await this.fs.lstat(path);
    if (!stat.isFile || stat.size > 8 << 20)
      editorFailure("INVALID_ARGUMENT", "请选择分支内的 JSON 剪辑命令文件");
    try { return JSON.parse(await this.fs.readFile(path)); }
    catch { editorFailure("INVALID_ARGUMENT", "剪辑命令文件必须是 JSON 数组"); }
  }

  async *snapshot() {
    for (const path of this.fs.getAllPaths()) {
      if (!path.startsWith(scratchRoot + "/")) continue;
      const name = path.slice(scratchRoot.length + 1);
      if (protectedFile.test(path) || name.includes("\\") || name.includes(":")) continue;
      const stat = await this.fs.lstat(path);
      if (stat.isFile || stat.isDirectory) yield {
        name, mode: stat.mode, bytes: stat.isFile ? await this.fs.readFileBuffer(path) : undefined,
      };
    }
  }

  restore(name: string, mode: number, bytes?: Uint8Array) {
    const path = this.workFile(name);
    if (bytes) this.fs.writeFileSync(path, bytes, undefined, { mode });
    else this.fs.mkdirSync(path, { recursive: true });
  }

  definitions(): ToolDefinition<any, any>[] {
    const access = async (file: string) => { await this.fs.stat(this.path(file)); };
    const load = async (file: string) => Buffer.from(await this.fs.readFileBuffer(this.path(file)));
    const save = async (file: string, content: string) => this.fs.writeFile(this.path(file), content);
    const tools: ToolDefinition<any, any>[] = [
      createReadToolDefinition(this.cwd, { operations: {
        access: async file => { if (!this.skills.has(resolve(file))) await access(file); },
        readFile: file => {
          const source = this.skills.get(resolve(file));
          return source ? readFile(source).catch(() => editorFailure("CAPABILITY_UNAVAILABLE", "剪辑技能不可用")) : load(file);
        },
      } }),
      createWriteToolDefinition(this.cwd, { operations: {
        mkdir: file => this.fs.mkdir(this.path(file), { recursive: true }), writeFile: save,
      } }),
      createEditToolDefinition(this.cwd, { operations: { access, readFile: load, writeFile: save } }),
      createBashToolDefinition(this.cwd, { exposeSessionEnvironment: false, operations: {
        exec: async (command, _cwd, { signal, timeout, onData }) => {
          const deadline = AbortSignal.timeout(Math.min(30_000, Math.max(1, (timeout ?? 30) * 1000)));
          const result = await this.shell.exec(command, { cwd: scratchRoot,
            signal: signal ? AbortSignal.any([deadline, signal]) : deadline });
          // Keep Pi's output spool out of the host filesystem.
          const lines = (result.stdout + result.stderr).split("\n");
          const data = Buffer.from(lines.length > 1900 ? lines.slice(0, 1900).join("\n") + "\n[output truncated]" : lines.join("\n"));
          onData(data.length <= 48_000 ? data : Buffer.concat([data.subarray(0, 47_950), Buffer.from("\n[output truncated]")]));
          return { exitCode: result.exitCode };
        },
      } }),
    ];
    // Pi prefers the execution context's cwd over the factory argument.
    // Keep relative names and /work/... on the same virtual filesystem.
    return tools.map(tool => ({
      ...tool,
      execute: async (id, params, signal, update, ctx) => {
        this.check(tool.name, params);
        return tool.execute(id, params, signal, update, { ...ctx, cwd: this.cwd });
      },
    }));
  }
}

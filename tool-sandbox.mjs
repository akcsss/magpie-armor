// 插件内置工具的受限执行层：工件目录、进程环境、字节预算与取消信号都归属同一实例。
import { execFile } from "node:child_process";
import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";

const ALLOW = new Set([
  "nmap", "sqlmap", "hashcat", "ls", "cat", "head", "tail", "wc", "grep",
  "find", "file", "whois", "dig", "host",
]);

const DEFAULT_MAX_FILES = 200;
const DEFAULT_MAX_FILE_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_MAX_BUFFER = 1 << 20;

function byteSafePrefix(text, maxBytes) {
  const raw = Buffer.from(String(text ?? ""), "utf8");
  if (raw.length <= maxBytes) return { bytes: raw, text: raw.toString("utf8") };
  let end = Math.max(0, maxBytes);
  while (end > 0 && (raw[end] & 0xc0) === 0x80) end -= 1;
  const bytes = raw.subarray(0, end);
  return { bytes, text: bytes.toString("utf8") };
}

function toolEnv(dir) {
  // 只传运行命令所需的少量变量，避免把宿主凭据和环境秘密交给子进程。
  const env = {
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    HOME: process.env.ARMOR_TOOL_HOME || dir,
    TMPDIR: dir,
    LANG: process.env.LANG || "C.UTF-8",
  };
  if (process.env.LC_ALL) env.LC_ALL = process.env.LC_ALL;
  if (process.env.TZ) env.TZ = process.env.TZ;
  return env;
}

export function createToolSandbox({
  dir,
  onArtifact,
  execFileImpl = execFile,
  maxFiles = DEFAULT_MAX_FILES,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBuffer = DEFAULT_MAX_BUFFER,
} = {}) {
  if (!dir) throw new Error("artifact directory required");
  mkdirSync(dir, { recursive: true });

  const artifactRoot = String(dir).replace(/\/+$/, "");
  const artifactPrefix = artifactRoot + "/";

  function pruneArtifactDir() {
    try {
      const files = readdirSync(dir).filter((f) => f.includes("__"));
      if (files.length <= maxFiles) return;
      const older = files
        .map((f) => { try { return { f, m: statSync(join(dir, f)).mtimeMs }; } catch { return null; } })
        .filter(Boolean)
        .sort((a, b) => a.m - b.m)
        .slice(0, files.length - maxFiles);
      for (const { f } of older) { try { unlinkSync(join(dir, f)); } catch { } }
    } catch { }
  }

  function saveFile(args) {
    const name = basename(String(args?.path || "artifact.txt")).replace(/[^\w.\-]/g, "_").slice(0, 80) || "artifact.txt";
    const { bytes, text } = byteSafePrefix(args?.content, maxFileBytes);
    const id = randomUUID().replace(/-/g, "").slice(0, 12);
    const abs = join(dir, `${id}__${name}`);
    writeFileSync(abs, bytes, { mode: 0o600 });
    try { onArtifact?.(id, text); } catch { }
    pruneArtifactDir();
    return { id, url: `/files/${id}`, path: abs, bytes: bytes.length };
  }

  function execTool(args, options = {}) {
    const cmd = String(args?.command || "").trim();
    if (!cmd) return Promise.resolve({ error: "empty command" });
    if (/[;&|<>`$(){}\n]/.test(cmd)) return Promise.resolve({ error: "shell metacharacters not allowed" });
    const parts = cmd.split(/\s+/);
    if (parts[0].includes("/")) return Promise.resolve({ error: "command path not allowed; use a bare binary name" });
    const bin = basename(parts[0]);
    if (!ALLOW.has(bin)) return Promise.resolve({ error: `binary not allowed: ${bin}` });
    if (bin === "find" && parts.slice(1).some((arg) => /^-(?:exec|execdir|ok|okdir|delete|fls|fprint0?|fprintf)(?:=|$)/.test(arg))) {
      return Promise.resolve({ error: "find execution/deletion options are not allowed" });
    }
    const badArg = parts.slice(1).find((arg) => {
      if (!arg) return false;
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(arg)) return false;
      if (arg.startsWith("/")) {
        if (arg !== artifactRoot && !arg.startsWith(artifactPrefix)) return true;
        return arg.split("/").includes("..");
      }
      if (arg.startsWith("~")) return true;
      if (arg.split("/").includes("..")) return true;
      if (/(?:^|=)(?:\/|~)/.test(arg)) return true;
      if (/^-[A-Za-z]+\//.test(arg)) return true;
      return false;
    });
    if (badArg) return Promise.resolve({ error: `path outside artifacts not allowed: ${badArg}` });
    const signal = options.signal;
    if (signal?.aborted) return Promise.resolve({ error: "cancelled", exit: 1, cancelled: true });
    const remaining = Number.isFinite(options.remainingMs) ? Math.max(0, options.remainingMs) : timeoutMs;
    if (remaining <= 0) return Promise.resolve({ error: "request budget exhausted", exit: 1, timeout: false });
    const budget = Math.max(1, Math.min(Number.isFinite(options.timeoutMs) ? options.timeoutMs : timeoutMs, remaining));
    let artifactNames = [];
    try { artifactNames = readdirSync(dir).filter((name) => name.includes("__")); } catch { }
    const resolveArtifact = (arg) => {
      if (!arg || arg.startsWith("-") || arg.includes("/") || /^[a-z][a-z0-9+.-]*:\/\//i.test(arg)) return arg;
      const matches = artifactNames.filter((name) => name.endsWith(`__${arg}`));
      if (!matches.length) return arg;
      matches.sort((a, b) => {
        try { return statSync(join(dir, b)).mtimeMs - statSync(join(dir, a)).mtimeMs; }
        catch { return 0; }
      });
      return matches[0];
    };
    return new Promise((resolve) => {
      let settled = false;
      let abortHandler = null;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (abortHandler) signal?.removeEventListener?.("abort", abortHandler);
        resolve(result);
      };
      let child;
      try {
        child = execFileImpl(parts[0], parts.slice(1).map(resolveArtifact), {
          cwd: dir,
          timeout: budget,
          maxBuffer,
          env: toolEnv(dir),
          signal,
        }, (error, stdout, stderr) => {
          const aborted = !!signal?.aborted;
          finish({
            exit: error ? (typeof error.code === "number" ? error.code : 1) : 0,
            stdout: String(stdout || "").slice(0, 8000),
            stderr: String(stderr || "").slice(0, 2000),
            timeout: !!(error && error.killed),
            ...(aborted ? { cancelled: true } : {}),
          });
        });
      } catch (error) {
        finish({ exit: 1, stdout: "", stderr: String(error?.message || error).slice(0, 2000), timeout: false });
        return;
      }
      if (signal) {
        abortHandler = () => {
          try { child?.kill?.("SIGTERM"); } catch { }
          finish({ exit: 1, stdout: "", stderr: "cancelled", timeout: false, cancelled: true });
        };
        if (signal.aborted) abortHandler();
        else signal.addEventListener("abort", abortHandler, { once: true });
      }
    });
  }

  return { dir, saveFile, execTool, pruneArtifactDir };
}

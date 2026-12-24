import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createToolSandbox } from "../tool-sandbox.mjs";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "armor-tool-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("saveFile limits bytes safely and records artifacts", (t) => {
  const dir = tempDir(t);
  const artifacts = [];
  const sandbox = createToolSandbox({ dir, maxFileBytes: 16, onArtifact: (id, text) => artifacts.push({ id, text }) });
  const content = "中文内容超出上限"; // 24 UTF-8 bytes
  const out = sandbox.saveFile({ path: "note.txt", content });
  assert.ok(out.bytes <= 16);
  assert.equal(statSync(out.path).size, out.bytes);
  assert.equal(Buffer.byteLength(readFileSync(out.path, "utf8")), out.bytes);
  assert.equal(artifacts.length, 1);
  assert.equal(artifacts[0].id, out.id);
  assert.equal(artifacts[0].text, readFileSync(out.path, "utf8"));
});

test("saveFile prunes oldest artifacts beyond maxFiles", (t) => {
  const dir = tempDir(t);
  const sandbox = createToolSandbox({ dir, maxFiles: 2 });
  for (let i = 0; i < 3; i += 1) sandbox.saveFile({ path: `f${i}.txt`, content: String(i) });
  assert.equal(readdirSync(dir).filter((name) => name.includes("__")).length, 2);
});

test("execTool rejects paths outside the sandbox", async (t) => {
  const dir = tempDir(t);
  let invoked = false;
  const sandbox = createToolSandbox({ dir, execFileImpl: () => { invoked = true; } });
  const out = await sandbox.execTool({ command: "cat /etc/passwd" });
  assert.match(out.error, /path outside artifacts/);
  assert.equal(invoked, false);
});

test("execTool passes a minimal environment without host secrets", async (t) => {
  const dir = tempDir(t);
  const previous = process.env.ARMOR_TEST_SECRET;
  process.env.ARMOR_TEST_SECRET = "do-not-pass";
  t.after(() => {
    if (previous === undefined) delete process.env.ARMOR_TEST_SECRET;
    else process.env.ARMOR_TEST_SECRET = previous;
  });
  let captured;
  const sandbox = createToolSandbox({
    dir,
    execFileImpl: (bin, args, options, callback) => {
      captured = { bin, args, options };
      callback(null, "ok\n", "");
      return { kill() { } };
    },
  });
  const out = await sandbox.execTool({ command: "ls -la" });
  assert.equal(out.exit, 0);
  assert.equal(captured.bin, "ls");
  assert.equal(captured.options.cwd, dir);
  assert.equal(captured.options.env.HOME, dir);
  assert.equal("ARMOR_TEST_SECRET" in captured.options.env, false);
  assert.equal("PATH" in captured.options.env, true);
});

test("execTool respects cancellation and request budget", async (t) => {
  const dir = tempDir(t);
  const controller = new AbortController();
  let killed = false;
  const sandbox = createToolSandbox({
    dir,
    execFileImpl: () => {
      setTimeout(() => controller.abort(), 5);
      return { kill() { killed = true; } };
    },
  });
  const out = await sandbox.execTool({ command: "ls" }, { signal: controller.signal });
  assert.equal(out.cancelled, true);
  assert.equal(killed, true);

  let invoked = false;
  const noBudget = createToolSandbox({ dir, execFileImpl: () => { invoked = true; } });
  const expired = await noBudget.execTool({ command: "ls" }, { remainingMs: 0 });
  assert.match(expired.error, /budget/);
  assert.equal(invoked, false);
});

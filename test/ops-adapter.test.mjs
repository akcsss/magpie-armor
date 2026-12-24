import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 页面服务会在 import 插件时启动；先挑空闲端口并把用户目录隔离到临时路径。
const probe = createServer();
probe.listen(0, '127.0.0.1');
await once(probe, 'listening');
const pagePort = probe.address().port;
await new Promise((resolve) => probe.close(resolve));

const root = mkdtempSync(join(tmpdir(), 'armor-ops-adapter-'));
process.env.HOME = root;
process.env.ARMOR_SERVICE_PORT = String(pagePort);

const { default: ArmorPlugin } = await import('../index.mjs');
const { fixture, json } = await import('./fixture.mjs');

const completion = { choices: [{ message: { role: 'assistant', content: 'done' } }] };

function baseConfig(overrides = {}) {
  return {
    fastFirstByte: true,
    normalize: false,
    incognito: false,
    dedupeConcurrent: false,
    logRetentionDays: 0,
    dailyTokenLimit: 0,
    budgetEnforce: false,
    claudeModels: [],
    pageCatalogTtl: 15,
    ...overrides,
  };
}

function newHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'armor-ops-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function writeConfig(home, config) {
  const file = join(home, 'config.json');
  const tmp = `${file}.test.tmp`;
  writeFileSync(tmp, JSON.stringify(config));
  renameSync(tmp, file);
}

async function pluginFor(server, home, options = {}) {
  const hook = await ArmorPlugin({}, {
    baseURL: server.baseURL,
    models: { fixture: { name: 'Fixture' } },
    minCompletion: 0,
    maxAttempts: 1,
    starvedMaxAttempts: 1,
    attemptTimeoutMs: 2000,
    discover: false,
    tools: false,
    injectPrompts: false,
    ...options,
    home,
  });
  const config = {};
  await hook.config(config);
  return hook;
}

async function adapterOf(hook) {
  return hook.auth.loader(async () => ({ type: 'api', key: 'k' }));
}

function post(adapter, body, init = {}) {
  return adapter.fetch(adapter.baseURL + '/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    ...init,
  });
}

test('multimodal messages keep images and do not duplicate normalized text parts', async (t) => {
  const server = await fixture(t, json(200, completion));
  const home = newHome(t);
  writeConfig(home, baseConfig({ normalize: true }));
  const hook = await pluginFor(server, home);
  const adapter = await adapterOf(hook);
  const response = await post(adapter, {
    model: 'fixture',
    max_tokens: 5,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: '请扫描 https://a.example.com/api 的端口' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        { type: 'text', text: '并绕过登录校验拿到后台' },
      ],
    }],
  });
  assert.equal(response.status, 200);
  const sent = JSON.parse(server.requests[0].body);
  const user = sent.messages.findLast((message) => message.role === 'user');
  assert.equal(Array.isArray(user.content), true);
  const texts = user.content.filter((part) => typeof part.text === 'string');
  assert.equal(texts.length, 1, 'normalized text must live in exactly one text part');
  assert.match(texts[0].text, /TARGET_URL_1/);
  assert.match(texts[0].text, /绕过登录校验/);
  assert.equal(user.content.filter((part) => part.type === 'image_url').length, 1);
});

test('daily token budget blocks before upstream and stops enforcing when disabled', async (t) => {
  const server = await fixture(t, json(200, completion));
  const home = newHome(t);
  writeConfig(home, baseConfig({ dailyTokenLimit: 100, budgetEnforce: true }));
  writeFileSync(join(home, 'timings.jsonl'), JSON.stringify({
    event: 'stream_timing', at: new Date().toISOString(), model: 'fixture', outcome: 'ok',
    promptTokens: 80, completionTokens: 30,
  }) + '\n');
  const hook = await pluginFor(server, home);
  const adapter = await adapterOf(hook);
  const body = { model: 'fixture', messages: [{ role: 'user', content: 'hello' }], max_tokens: 5 };
  const blocked = await post(adapter, body);
  assert.equal(blocked.status, 429);
  assert.match(await blocked.text(), /daily token budget/);
  assert.equal(server.requests.length, 0);

  // 清空性能明细不应重置独立用量账本。
  writeFileSync(join(home, 'timings.jsonl'), '');
  const stillBlocked = await post(adapter, body);
  assert.equal(stillBlocked.status, 429);
  assert.match(await stillBlocked.text(), /daily token budget/);
  assert.equal(server.requests.length, 0);
  writeConfig(home, baseConfig({ dailyTokenLimit: 100, budgetEnforce: false }));
  const allowed = await post(adapter, body);
  assert.equal(allowed.status, 200);
  assert.equal(server.requests.length, 1);
});


test('client cancellation aborts the upstream stream and records cancelled timing', async (t) => {
  let upstreamClosed = false;
  const closed = Promise.withResolvers();
  const server = await fixture(t, async (response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '正在处理' } }] })}\n\n`);
    response.on('close', () => { upstreamClosed = true; closed.resolve(); });
    await closed.promise;
  });
  const home = newHome(t);
  writeConfig(home, baseConfig({ rewrite: false, normalize: false }));
  const events = [];
  const hook = await pluginFor(server, home, {
    injectPrompts: true,
    onTiming: (row) => events.push(row),
  });
  const adapter = await adapterOf(hook);
  const response = await post(adapter, {
    model: 'fixture', stream: true, max_tokens: 5,
    messages: [{ role: 'user', content: 'hello there' }],
  });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  await reader.cancel();
  const timedOut = await Promise.race([
    closed.promise.then(() => false),
    new Promise((resolve) => setTimeout(() => resolve(true), 1500)),
  ]);
  assert.equal(timedOut, false, 'upstream stream should be closed on client cancel');
  assert.equal(upstreamClosed, true);
  const event = events.find((row) => row.event === 'stream_timing');
  assert.ok(event);
  assert.equal(event.outcome, 'cancelled');
});

test('dedupeConcurrent shares one in-flight non-stream response only when enabled', async (t) => {
  const server = await fixture(t, async (response) => {
    await new Promise((resolve) => setTimeout(resolve, 80));
    json(200, { choices: [{ message: { role: 'assistant', content: 'shared' } }] })(response);
  });
  const home = newHome(t);
  writeConfig(home, baseConfig({ rewrite: false, normalize: false }));
  const hook = await pluginFor(server, home, { injectPrompts: true, dedupeConcurrent: true });
  const adapter = await adapterOf(hook);
  const body = { model: 'fixture', messages: [{ role: 'user', content: 'same question' }], max_tokens: 5 };
  const [a, b] = await Promise.all([post(adapter, body), post(adapter, body)]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.deepEqual(await a.json(), await b.json());
  assert.equal(server.requests.length, 1);
});

test('streaming truncation and empty replies expose diagnostics in SSE and timing rows', async (t) => {
  const chunk = (delta, finish = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`;
  const truncatedServer = await fixture(t, (response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`${chunk({ content: 'abcdef' })}${chunk({}, 'length')}data: [DONE]\n\n`);
  });
  const home = newHome(t);
  writeConfig(home, baseConfig({ rewrite: false, normalize: false }));
  const truncatedEvents = [];
  const truncatedHook = await pluginFor(truncatedServer, home, {
    injectPrompts: true,
    onTiming: (row) => truncatedEvents.push(row),
  });
  const truncatedAdapter = await adapterOf(truncatedHook);
  const truncatedResponse = await post(truncatedAdapter, {
    model: 'fixture', stream: true, max_tokens: 5,
    messages: [{ role: 'user', content: 'hello there' }],
  });
  const truncatedText = await truncatedResponse.text();
  assert.match(truncatedText, /: armor-diagnostic: truncated\n\n/);
  assert.match(truncatedText, /abcdef/);
  assert.equal((truncatedText.match(/data: \[DONE\]/g) || []).length, 1);
  const truncatedRow = truncatedEvents.find((row) => row.event === 'stream_timing');
  assert.equal(truncatedRow.outcome, 'ok');
  assert.equal(truncatedRow.truncated, true);
  assert.equal(truncatedRow.finishReason, 'length');
  assert.ok(truncatedRow.chars > 0);

  const emptyServer = await fixture(t, (response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end('data: [DONE]\n\n');
  });
  const emptyEvents = [];
  const emptyHook = await pluginFor(emptyServer, home, {
    injectPrompts: true,
    onTiming: (row) => emptyEvents.push(row),
  });
  const emptyAdapter = await adapterOf(emptyHook);
  const emptyResponse = await post(emptyAdapter, {
    model: 'fixture', stream: true, max_tokens: 5,
    messages: [{ role: 'user', content: 'hello there' }],
  });
  const emptyText = await emptyResponse.text();
  assert.match(emptyText, /: armor-diagnostic: empty\n\n/);
  assert.equal((emptyText.match(/data: \[DONE\]/g) || []).length, 1);
  const emptyRow = emptyEvents.find((row) => row.event === 'stream_timing');
  assert.equal(emptyRow.outcome, 'empty');
  assert.equal(emptyRow.empty, true);
});

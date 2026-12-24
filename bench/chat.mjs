// Run from the checkout with node bench/chat.mjs. JSONL output contains measurements only.
import { mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait, setImmediate as nextTick } from 'node:timers/promises';
import { strict as assert } from 'node:assert';

const baseURL = 'http://127.0.0.1:3425/v1';
const paid = process.argv.includes('--workbuddy');
const releaseAfterMs = process.env.ARMOR_RELEASE_MS === undefined ? undefined : Number(process.env.ARMOR_RELEASE_MS);
const model = paid ? 'workbuddy/deepseek-v4.1-flash' : 'opencode-go/deepseek-v4.1-flash-free';
const alias = model.replace('/', '-');
const key = 'magpie-probe';
const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
const chat = {
  messages: [{ role: 'user', content: '周末我想带家人去公园散步，请用三句话介绍出发前的准备、途中休息和回家后的放松方法。' }],
  stream: true, stream_options: { include_usage: true }, temperature: 0, max_tokens: 2048,
  reasoning_effort: process.argv.includes('--no-thinking') ? 'none' : 'low',
};
const log = data => console.log(JSON.stringify(data));
const median = xs => (xs.sort((a, b) => a - b)[49] + xs[50]) / 2;

// Both arms run serially in this isolated process. Time actual upstream content,
// never role-only events, reasoning, or the adapter's synthetic HTTP 200.
const upstream = globalThis.fetch;
let timing;
async function timedFetch(url, init) {
  assert.equal(url, `${baseURL}/chat/completions`);
  const request = JSON.parse(init.body);
  assert.equal(request.model, model);
  assert.equal(request.reasoning_effort, chat.reasoning_effort);
  const trace = timing;
  trace.requests++;
  trace.sent = performance.now();
  const response = await upstream(url, init);
  trace.headers = performance.now();
  if (!response.ok) return response;
  let rest = '';
  const decoder = new TextDecoder();
  const stream = response.body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      if (!trace.body) {
        const now = performance.now();
        trace.bytes ??= now;
        const lines = (rest + decoder.decode(chunk, { stream: true })).split('\n');
        rest = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data:') || line.slice(5).trim() === '[DONE]') continue;
          const delta = JSON.parse(line.slice(5)).choices?.[0]?.delta;
          if (delta?.reasoning_content) trace.thinking ??= now;
          if (delta?.content?.trim()) { trace.body = now; break; }
        }
      }
      controller.enqueue(chunk);
    },
  }));
  return new Response(stream, { headers: response.headers, status: response.status });
}

async function measure(send, id) {
  const init = { method: 'POST', headers, body: JSON.stringify({ model: id, ...chat }), signal: AbortSignal.timeout(60000) };
  timing = { requests: 0 };
  const start = performance.now();
  const res = await send(`${baseURL}/chat/completions`, init);
  if (!res.ok) {
    await res.body?.cancel();
    throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status, retry: res.headers.get('retry-after') });
  }
  let first, end, usage, done = false, rest = '', seenModel;
  const decoder = new TextDecoder();
  for await (const bytes of res.body) {
    const now = performance.now();
    const lines = (rest + decoder.decode(bytes, { stream: true })).split('\n');
    rest = lines.pop();
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') { done = true; continue; }
      const event = JSON.parse(data);
      if (event.error) throw Object.assign(new Error(`SSE ${event.error.status ?? event.error.code}`), { status: Number(event.error.status ?? event.error.code) });
      if (event.model) { assert.equal(event.model, model); seenModel = event.model; }
      if (event.usage) usage = event.usage;
      const content = event.choices?.[0]?.delta?.content;
      if (typeof content === 'string' && content.length) {
        if (content.trim()) first ??= now;
        end = now;
      }
    }
  }
  const totalMs = performance.now() - start;
  assert.ok(done && seenModel && end > first, 'missing model, complete stream or measurable output interval');
  const input = usage?.prompt_tokens;
  const cached = usage?.prompt_tokens_details?.cached_tokens ?? usage?.prompt_cache_hit_tokens;
  const output = usage?.completion_tokens;
  const reasoning = usage?.completion_tokens_details?.reasoning_tokens ?? 0;
  assert.ok(Number.isInteger(input) && input > 0 && Number.isInteger(cached) && cached >= 0 && cached <= input, 'missing or invalid cache count');
  assert.ok(Number.isInteger(output) && Number.isInteger(reasoning) && reasoning >= 0 && output > reasoning + 1, 'invalid output count');
  const visible = output - reasoning;
  assert.ok(timing.body && timing.requests === 1, 'missing upstream text or multiple generation attempts');
  return {
    ttftMs: first - start, outputMs: end - first, totalMs, input, cached, output, reasoning,
    prepareMs: timing.sent - start, upstreamMs: timing.body - timing.sent, holdMs: first - timing.body,
    headersMs: timing.headers - timing.sent, firstByteMs: timing.bytes - timing.sent,
    thinkingMs: timing.thinking ? timing.body - timing.thinking : 0,
    tps: (visible - 1) * 1000 / (end - first), endToEndTps: visible * 1000 / totalMs
  };
}

function summary(rows) {
  assert.equal(rows.length, 100);
  const sum = k => rows.reduce((n, r) => n + r[k], 0);
  const mid = k => median(rows.map(r => r[k]));
  return {
    n: rows.length, ttftMs: mid('ttftMs'), tps: mid('tps'), endToEndTps: mid('endToEndTps'),
    prepareMs: mid('prepareMs'), upstreamMs: mid('upstreamMs'), holdMs: mid('holdMs'),
    headersMs: mid('headersMs'), firstByteMs: mid('firstByteMs'), thinkingMs: mid('thinkingMs'), reasoning: mid('reasoning'),
    input: sum('input'), cached: sum('cached'), hit: sum('cached') / sum('input')
  };
}

async function benchmark(home, plugin, servicePort) {
  const catalog = await fetch(`${baseURL}/models`, { headers, signal: AbortSignal.timeout(5000) });
  const row = (await catalog.json()).data.find(r => r.id === model);
  if (!paid) assert.ok(row?.free === true && row.rate === 0, 'free route unavailable');
  assert.ok(row?.reasoning_levels.includes(chat.reasoning_effort), 'requested reasoning level unavailable');
  const hook = await plugin({}, {
    baseURL, discover: false, modelMap: { [alias]: model }, models: { [model]: row },
    servicePort, releaseAfterMs, home, fallbacks: '', tools: false
  });
  await hook.config({});
  const loader = await hook.auth.loader(async () => ({ type: 'api', key }));
  const samples = { native: [], armor: [] };
  let retries = 0;
  globalThis.fetch = timedFetch;
  log({ model, pairs: 100, effort: chat.reasoning_effort, releaseAfterMs: releaseAfterMs ?? 'default', start: new Date() });
  for (let pair = 1; pair <= 100; pair++) {
    for (const arm of pair % 2 ? ['native', 'armor'] : ['armor', 'native']) {
      for (; ;) {
        try {
          const result = arm === 'native' ? await measure(fetch, model) : await measure(loader.fetch, alias);
          samples[arm].push(result);
          log({ pair, arm, ...result });
          break;
        } catch (error) {
          log({ pair, arm, error: error.message, retries });
          if (error.status !== 429 || retries >= 10) throw error;
          retries++;
          const delay = Number(error.retry) * 1000 || Date.parse(error.retry) - Date.now() || 0;
          await wait(Math.max(delay, Math.min(60000, 1000 * 2 ** retries)));
        }
      }
    }
  }
  const native = summary(samples.native), armor = summary(samples.armor);
  const extra = armor.ttftMs - native.ttftMs, ratio = armor.tps / native.tps;
  const pass = extra <= 100 && ratio >= 0.95 && armor.hit >= 0.90;
  log({ native, armor, extra, ratio, retries, pass });
  return pass;
}

const home = mkdtempSync(fileURLToPath(new URL('./.chat-', import.meta.url)));
for (const name of Object.keys(process.env)) if (name.startsWith('ARMOR_')) delete process.env[name];
Object.assign(process.env, { HOME: home, ARMOR_FILES: home, ARMOR_REWRITE_HOME: home, ARMOR_SERVICE_PORT: '0' });
let service;
try {
  const { default: plugin } = await import('../opencode.mjs');
  // Let the ephemeral listener bind before the plugin attempts to reuse it.
  await nextTick();
  const { startArmorService } = await import('../service.mjs');
  service = startArmorService({ home, port: 0 });
  process.exitCode = await benchmark(home, plugin, service.address().port) ? 0 : 1;
} finally {
  globalThis.fetch = upstream;
  service?.close();
  rmSync(home, { recursive: true, force: true });
}

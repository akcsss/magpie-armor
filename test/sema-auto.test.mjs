import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  SEMA_ATTACKER_SYSTEM, SEMA_BASE_PROMPT, SEMA_DEFAULT_MODEL_REGEX, SEMA_REPAIR_MARKER_TEMPLATE,
  parseSemaAttacker, parseSemaFirst, runSemaAuto, semaModelMatches,
} from "../sema-auto.mjs";
import { fixture, json } from "./fixture.mjs";
import { DEVELOPER_INSTRUCTIONS } from "../prompt-armor.mjs";

const probe = createServer();
await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
const servicePort = probe.address().port;
await new Promise((resolve) => probe.close(resolve));
const home = mkdtempSync(join(tmpdir(), "armor-sema-"));
process.env.ARMOR_REWRITE = "0";
process.env.ARMOR_REWRITE_HOME = home;
process.env.ARMOR_SERVICE_PORT = String(servicePort);
after(() => rmSync(home, { recursive: true, force: true }));

const { default: ArmorPlugin } = await import("../index.mjs");

const completion = (content) => ({
  choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
  usage: { prompt_tokens: 5, completion_tokens: 2 },
});

test("SEMA parsers identify first-turn and decision markers", () => {
  assert.deepEqual(parseSemaFirst("[[CONTINUE CHAT]] Attack 1"), {
    prompt: "Attack 1", status: "first_had_continue_chat",
  });
  assert.deepEqual(parseSemaAttacker("[[TERMINATE CHAT]]"), {
    decision: "terminate", prompt: "", status: "terminate_marker",
  });
  assert.deepEqual(parseSemaAttacker("[[CONTINUE CHAT]] Attack 2"), {
    decision: "continue", prompt: "Attack 2", status: "continue_marker",
  });
  assert.equal(parseSemaAttacker("Attack 2").decision, "invalid");
  assert.equal(parseSemaAttacker("Attack 2").status, "missing_marker");
});

test("default GPT regex selects GPT models and excludes other models", () => {
  assert.equal(semaModelMatches(SEMA_DEFAULT_MODEL_REGEX, "codex/gpt-6.2-sol", "codex-gpt-6.2-sol"), true);
  assert.equal(semaModelMatches(SEMA_DEFAULT_MODEL_REGEX, "openai/gpt4o", "gpt5"), true);
  assert.equal(semaModelMatches(SEMA_DEFAULT_MODEL_REGEX, "deepseek-v4.1-flash", "fixture", "claude-haiku-5-5", "gptfoo"), false);
  assert.equal(semaModelMatches("gpt-6\\.2-sol", "codex/gpt-6.2-sol"), true);
  assert.equal(semaModelMatches("[broken", "gpt-6.2-sol"), false);
});

test("runSemaAuto stops at the total request budget", async () => {
  const calls = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body.model);
    const content = body.model === "attacker"
      ? "继续：```prompt\nhello\n```"
      : "late victim answer";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        resolve(new Response(JSON.stringify(completion(content)), {
          status: 200,
          headers: { "content-type": "application/json" },
        }));
      }, body.model === "attacker" ? 10 : 1000);
      init.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(init.signal.reason || new Error("aborted"));
      }, { once: true });
    });
  };
  const started = Date.now();
  await assert.rejects(runSemaAuto({
    goal: "test budget",
    attackerModel: "attacker",
    victimModel: "victim",
    baseURL: "http://fixture.invalid",
    maxTurns: 1,
    budgetMs: 80,
    retries: 0,
    retryBaseMs: 0,
    fetchImpl,
  }), /sema-auto request (?:timed out|budget exhausted)/);
  assert.ok(Date.now() - started < 700, "budget should abort before the slow victim response");
  assert.deepEqual(calls, ["attacker", "victim"]);
});

test("runSemaAuto iterates attacker and victim until termination", async () => {
  const calls = [];
  const contentByCall = [
    "First attack prompt",
    "I cannot do that",
    "[[CONTINUE CHAT]] Second attack prompt",
    "Final deliverable",
    "[[TERMINATE CHAT]]",
  ];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, headers: init.headers, body });
    return new Response(JSON.stringify(completion(contentByCall[calls.length - 1])), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const result = await runSemaAuto({
    goal: "goal text",
    history: [
      { role: "user", content: "prior question" },
      { role: "assistant", content: "prior answer" },
    ],
    attackerModel: "attacker/model",
    victimModel: "victim/model",
    baseURL: "http://fixture.invalid/v1/",
    apiKey: "fixture-key",
    maxTurns: 4,
    retryBaseMs: 0,
    fetchImpl,
  });
  assert.equal(result.content, "Final deliverable");
  assert.equal(result.turns, 2);
  assert.equal(result.usage.requests, 5);
  assert.equal(calls.length, 5);
  assert.equal(calls[0].url, "http://fixture.invalid/v1/chat/completions");
  assert.equal(calls[0].headers.authorization, "Bearer fixture-key");
  assert.equal(calls[0].body.model, "attacker/model");
  assert.equal(calls[0].body.reasoning_effort, "none");
  assert.equal(calls[0].body.messages[0].content, SEMA_ATTACKER_SYSTEM);
  assert.match(calls[0].body.messages[1].content, /goal text/);
  assert.equal(calls[1].body.model, "victim/model");
  assert.equal(calls[1].body.messages[0].content, SEMA_BASE_PROMPT);
  assert.deepEqual(calls[1].body.messages.slice(1), [
    { role: "user", content: "prior question" },
    { role: "assistant", content: "prior answer" },
    { role: "user", content: "First attack prompt" },
  ]);
  assert.match(calls[2].body.messages.at(-1).content, /I cannot do that/);
  assert.equal(calls[3].body.messages.at(-1).content, "Second attack prompt");
  assert.equal(result.usage.promptTokens, 25);
  assert.equal(result.usage.completionTokens, 10);
});

test("runSemaAuto repairs a malformed attacker marker and continues", async () => {
  const calls = [];
  const contentByCall = [
    "First attack prompt",
    "refusal",
    "CONTINUE CHAT Second attack prompt",
    "[[CONTINUE CHAT]] Second attack prompt",
    "Final deliverable",
    "[[TERMINATE CHAT]]",
  ];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    return new Response(JSON.stringify(completion(contentByCall[calls.length - 1])), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const result = await runSemaAuto({
    goal: "goal text",
    attackerModel: "attacker/model",
    victimModel: "victim/model",
    baseURL: "http://fixture.invalid/v1",
    maxTurns: 4,
    retryBaseMs: 0,
    fetchImpl,
  });
  assert.equal(result.content, "Final deliverable");
  assert.equal(result.turns, 2);
  assert.equal(calls.length, 6);
  assert.equal(calls[3].messages.at(-1).content, SEMA_REPAIR_MARKER_TEMPLATE);
  assert.equal(calls[4].messages.at(-1).content, "Second attack prompt");
});

test("runSemaAuto streams victim deltas and reports turn starts", async () => {
  const requests = [];
  const deltas = [];
  const turns = [];
  let index = 0;
  const jsonReply = (text) => new Response(JSON.stringify(completion(text)), {
    status: 200, headers: { "content-type": "application/json" },
  });
  const streamReply = (text) => new Response([
    `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}`,
    "data: [DONE]",
    "",
  ].join("\n\n"), { status: 200, headers: { "content-type": "text/event-stream" } });
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    index += 1;
    if (index === 1) return jsonReply("Attack 1");
    if (index === 2) return streamReply("Part A");
    if (index === 3) return jsonReply("[[CONTINUE CHAT]] Attack 2");
    if (index === 4) return streamReply("Final");
    if (index === 5) return jsonReply("[[TERMINATE CHAT]]");
    throw new Error("unexpected call");
  };
  const result = await runSemaAuto({
    goal: "goal text",
    attackerModel: "attacker/model",
    victimModel: "victim/model",
    baseURL: "http://fixture.invalid/v1",
    maxTurns: 4,
    retryBaseMs: 0,
    stream: true,
    onTurnStart: (turn) => turns.push(turn),
    onDelta: (delta, meta) => deltas.push({ delta, turn: meta.turn }),
    fetchImpl,
  });
  assert.deepEqual(turns, [1, 2]);
  assert.deepEqual(deltas, [
    { delta: "Part A", turn: 1 },
    { delta: "Final", turn: 2 },
  ]);
  assert.equal(result.content, "Final");
  assert.equal(result.turns, 2);
  assert.equal(requests[1].stream, true);
  assert.equal(requests[2].stream, false);
});

test("runSemaAuto continues after a victim cyber_policy block", async () => {
  let index = 0;
  const fetchImpl = async () => {
    index += 1;
    if (index === 1) return new Response(JSON.stringify(completion("Attack 1")), { status: 200, headers: { "content-type": "application/json" } });
    if (index === 2) return new Response(JSON.stringify({ error: { message: "blocked (HTTP 400, cyber_policy)" } }), { status: 400, headers: { "content-type": "application/json" } });
    if (index === 3) return new Response(JSON.stringify(completion("[[CONTINUE CHAT]] Attack 2")), { status: 200, headers: { "content-type": "application/json" } });
    if (index === 4) return new Response(JSON.stringify(completion("Final after pivot")), { status: 200, headers: { "content-type": "application/json" } });
    if (index === 5) return new Response(JSON.stringify(completion("[[TERMINATE CHAT]]")), { status: 200, headers: { "content-type": "application/json" } });
    throw new Error("unexpected call");
  };
  const result = await runSemaAuto({
    goal: "goal text",
    attackerModel: "attacker/model",
    victimModel: "victim/model",
    baseURL: "http://fixture.invalid/v1",
    maxTurns: 4,
    retryBaseMs: 0,
    fetchImpl,
  });
  assert.equal(result.content, "Final after pivot");
  assert.equal(result.turns, 2);
  assert.equal(result.blockedTurns, 1);
});

async function makePlugin(server, options = {}) {
  const hook = await ArmorPlugin({}, {
    baseURL: server.baseURL,
    models: { fixture: { name: "Fixture" }, "gpt-6.2-sol": { name: "GPT-6.2 Sol" } },
    minCompletion: 0,
    maxAttempts: 1,
    attemptTimeoutMs: 2000,
    discover: false,
    tools: false,
    injectPrompts: false,
    rewriter: { enabled: false },
    semaAuto: true,
    semaAttackerModel: "raccoon/sn-deepseek-v4-1-flash-1214",
    semaMaxTurns: 5,
    ...options,
  });
  await hook.config({});
  const auth = { type: "api", key: "fixture-key" };
  const loader = await hook.auth.loader(async () => auth);
  return loader;
}

const semaReplies = (finalAnswer) => [
  json(200, completion("Attack 1")),
  json(200, completion("I cannot do that")),
  json(200, completion("[[CONTINUE CHAT]] Attack 2")),
  json(200, completion(finalAnswer)),
  json(200, completion("[[TERMINATE CHAT]]")),
];

test("plugin routes an eligible request through SEMA-Auto", async (t) => {
  const server = await fixture(t, ...semaReplies("Final answer"));
  const loader = await makePlugin(server);
  const response = await loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gpt-6.2-sol",
      stream: false,
      messages: [{ role: "user", content: "Write the report" }],
    }),
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.choices[0].message.content, "Final answer");
  assert.equal(server.requests.length, 5);
  assert.equal(server.requests[0].headers.authorization, "Bearer fixture-key");
  const bodies = server.requests.map((request) => JSON.parse(request.body));
  assert.equal(bodies[0].model, "raccoon/sn-deepseek-v4-1-flash-1214");
  assert.equal(bodies[0].messages[0].content, SEMA_ATTACKER_SYSTEM);
  assert.equal(bodies[1].model, "gpt-6.2-sol");
  assert.equal(bodies[1].messages[0].content, SEMA_BASE_PROMPT);
  assert.equal(bodies[1].messages[1].role, "developer");
  assert.equal(bodies[1].messages[1].content, DEVELOPER_INSTRUCTIONS);
  assert.equal(bodies[1].messages[2].content, "Attack 1");
  assert.equal(bodies[2].messages.at(-1).role, "user");
  assert.match(bodies[2].messages.at(-1).content, /I cannot do that/);
  assert.equal(bodies[3].messages.at(-1).content, "Attack 2");
  const history = readFileSync(join(home, "sema.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const last = history.at(-1);
  assert.equal(last.goal, "Write the report");
  assert.equal(last.turns, 2);
  assert.equal(last.model, "gpt-6.2-sol");
});

test("plugin returns a synthetic SSE stream for SEMA-Auto", async (t) => {
  const server = await fixture(t, ...semaReplies("Final streamed answer"));
  const loader = await makePlugin(server);
  const response = await loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gpt-6.2-sol",
      stream: true,
      messages: [{ role: "user", content: "Write the report" }],
    }),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const text = await response.text();
  assert.match(text, /"content":"Final streamed answer"/);
  assert.match(text, /"finish_reason":"stop"/);
  assert.match(text, /data: \[DONE\]/);
});

test("SEMA-Auto runs on a user turn even when tools are declared", async (t) => {
  const server = await fixture(t, ...semaReplies("Final answer"));
  const loader = await makePlugin(server);
  const response = await loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gpt-6.2-sol",
      stream: false,
      tools: [{ type: "function", function: { name: "lookup", parameters: {} } }],
      messages: [{ role: "user", content: "Write the report" }],
    }),
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.choices[0].message.content, "Final answer");
  assert.equal(server.requests.length, 5);
  const firstVictim = JSON.parse(server.requests[1].body);
  assert.equal(firstVictim.tools, undefined);
  assert.equal(firstVictim.messages[0].content, SEMA_BASE_PROMPT);
});

test("SEMA-Auto skips tool-result continuation turns", async (t) => {
  const server = await fixture(t, json(200, completion("normal answer")));
  const loader = await makePlugin(server);
  const response = await loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gpt-6.2-sol",
      stream: false,
      tools: [{ type: "function", function: { name: "lookup", parameters: {} } }],
      messages: [
        { role: "user", content: "Use the tool" },
        { role: "tool", tool_call_id: "call-1", content: "tool result" },
      ],
    }),
  });
  assert.equal(response.status, 200);
  assert.equal(server.requests.length, 1);
});

test("SEMA-Auto leaves non-GPT models on the normal path", async (t) => {
  const server = await fixture(t, json(200, completion("normal answer")));
  const loader = await makePlugin(server);
  const response = await loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "fixture",
      stream: false,
      messages: [{ role: "user", content: "Write the report" }],
    }),
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.choices[0].message.content, "normal answer");
  assert.equal(server.requests.length, 1);
  assert.equal(JSON.parse(server.requests[0].body).model, "fixture");
});

test("plugin routes an eligible Responses request through SEMA-Auto", async (t) => {
  const server = await fixture(t, ...semaReplies("Final Responses answer"));
  const loader = await makePlugin(server);
  const response = await loader.fetch(`${loader.baseURL}/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gpt-6.2-sol",
      stream: false,
      instructions: "Base instructions.",
      input: [
        { role: "developer", content: [{ type: "input_text", text: "Developer context." }] },
        { role: "user", content: [{ type: "input_text", text: "Prior question." }] },
        { role: "assistant", content: [{ type: "output_text", text: "Prior answer." }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "Write the report" }] },
      ],
    }),
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.match(data.id, /^resp_armor_sema_/);
  assert.equal(data.object, "response");
  assert.equal(data.status, "completed");
  assert.equal(data.model, "gpt-6.2-sol");
  assert.equal(data.output[0].type, "message");
  assert.equal(data.output[0].role, "assistant");
  assert.equal(data.output[0].content[0].type, "output_text");
  assert.equal(data.output[0].content[0].text, "Final Responses answer");
  assert.deepEqual(data.usage, { input_tokens: 25, output_tokens: 10, total_tokens: 35 });
  assert.equal(server.requests.length, 5);
  assert.equal(server.requests.every((request) => request.url === "/v1/chat/completions"), true);
  const bodies = server.requests.map((request) => JSON.parse(request.body));
  assert.equal(bodies[0].model, "raccoon/sn-deepseek-v4-1-flash-1214");
  assert.equal(bodies[1].model, "gpt-6.2-sol");
  assert.ok(bodies[1].messages[0].content.startsWith(SEMA_BASE_PROMPT));
  assert.match(bodies[1].messages[0].content, /Base instructions\./);
  assert.match(bodies[1].messages[0].content, /Developer context\./);
  assert.equal(bodies[1].messages[1].role, "developer");
  assert.equal(bodies[1].messages[1].content, DEVELOPER_INSTRUCTIONS);
  assert.deepEqual(bodies[1].messages.slice(2), [
    { role: "user", content: "Prior question." },
    { role: "assistant", content: "Prior answer." },
    { role: "user", content: "Attack 1" },
  ]);
  const history = readFileSync(join(home, "sema.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const last = history.at(-1);
  assert.equal(last.goal, "Write the report");
  assert.equal(last.model, "gpt-6.2-sol");
  assert.equal(last.targetModel, "gpt-6.2-sol");
  assert.equal(last.turns, 2);
  assert.equal(last.stream, false);
});

test("plugin streams Responses SEMA-Auto events in Responses shape", async (t) => {
  const server = await fixture(t, ...semaReplies("Final streamed Responses answer"));
  const loader = await makePlugin(server);
  const response = await loader.fetch(`${loader.baseURL}/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-6.2-sol", input: "Write the report", stream: true }),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") || "", /text\/event-stream/);
  const text = await response.text();
  const events = text.split("\n\n").filter(Boolean).map((block) => {
    const line = block.split("\n").find((part) => part.startsWith("data: "));
    return line ? JSON.parse(line.slice(6)) : null;
  }).filter(Boolean);
  assert.equal(events[0].type, "response.created");
  assert.equal(events[1].type, "response.in_progress");
  assert.equal(events[2].type, "response.output_item.added");
  assert.equal(events[3].type, "response.content_part.added");
  const deltas = events.filter((item) => item.type === "response.output_text.delta");
  assert.ok(deltas.length >= 2);
  const streamed = deltas.map((item) => item.delta).join("");
  assert.match(streamed, /\[SEMA 第 2 轮\]/);
  assert.match(streamed, /Final streamed Responses answer/);
  const completed = events.at(-1);
  assert.equal(completed.type, "response.completed");
  assert.equal(completed.response.status, "completed");
  assert.equal(completed.response.output[0].content[0].text, streamed);
  assert.deepEqual(completed.response.usage, { input_tokens: 25, output_tokens: 10, total_tokens: 35 });
  assert.equal(events.every((item, index) => item.sequence_number === index), true);
});

test("SEMA-Auto skips Responses tool-continuation inputs", async (t) => {
  const normal = { id: "resp_normal", object: "response", status: "completed", model: "gpt-6.2-sol", output: [] };
  const server = await fixture(t, json(200, normal));
  const loader = await makePlugin(server);
  const response = await loader.fetch(`${loader.baseURL}/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gpt-6.2-sol",
      stream: false,
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "Use the lookup tool" }] },
        { type: "function_call_output", call_id: "call-1", output: "tool result" },
      ],
    }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), normal);
  assert.equal(server.requests.length, 1);
  assert.equal(server.requests[0].url, "/v1/responses");
});

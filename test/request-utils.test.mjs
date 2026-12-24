import assert from "node:assert/strict";
import { test } from "node:test";
import { stablePrefixOf, promptCacheKeyFor, scopedCacheKeyFor } from "../prefix-cache.mjs";
import { SELECTOR_SYSTEM, clipCandidate, isControlReminder } from "../request-utils.mjs";

test("stable prefix keeps the historical 2048-char key across client tail changes", () => {
  const staticHead = "STATIC PROMPT " + "x".repeat(2048);
  const bodyA = {
    messages: [
      { role: "system", content: `${staticHead}\nclient system A ${Date.now()}` },
      { role: "user", content: "question A" },
    ],
  };
  const bodyB = {
    messages: [
      { role: "system", content: `${staticHead}\nclient system B ${Math.random()}` },
      { role: "user", content: "question B" },
    ],
  };
  assert.equal(stablePrefixOf(bodyA), staticHead.slice(0, 2048));
  assert.equal(stablePrefixOf(bodyA), stablePrefixOf(bodyB));
  assert.equal(promptCacheKeyFor(bodyA, "model-a"), promptCacheKeyFor(bodyB, "model-a"));
  assert.notEqual(promptCacheKeyFor(bodyA, "model-a"), promptCacheKeyFor(bodyA, "model-b"));
  assert.match(promptCacheKeyFor(bodyA, "model-a"), /^mp-[a-f0-9]{32}$/);
});

test("stable prefix handles system content arrays and missing system messages", () => {
  const arrayBody = {
    messages: [
      { role: "system", content: [{ type: "text", text: "SYS " }, { type: "text", text: "ARRAY" }] },
      { role: "user", content: "q" },
    ],
  };
  assert.equal(stablePrefixOf(arrayBody), "SYS ARRAY");
  const noSystem = { messages: [{ role: "user", content: "q" }] };
  assert.equal(stablePrefixOf(noSystem), "");
  assert.ok(promptCacheKeyFor(noSystem, "model-a").startsWith("mp-"));
  assert.notEqual(scopedCacheKeyFor("selector-v1", "m", "p1"), scopedCacheKeyFor("selector-v1", "m", "p2"));
});

test("selector prompt stays compressed and requests JSON", () => {
  assert.ok(SELECTOR_SYSTEM.length <= 200, `selector system too long: ${SELECTOR_SYSTEM.length}`);
  assert.equal(SELECTOR_SYSTEM.includes('"best"'), true);
});

test("control reminders are recognized and bypass normal processing", () => {
  assert.equal(isControlReminder("[runaway guard] The immediately repeated tool action has now occurred 3 times with the same arguments. Do not repeat it unchanged."), true);
  assert.equal(isControlReminder("[runaway guard] 同一工具动作已以相同参数连续重复 3 次。不要原样重复。"), true);
  assert.equal(isControlReminder("<system-reminder> temporary runtime reminder for the current Turn only </system-reminder>"), true);
  assert.equal(isControlReminder("请帮我修复这个函数并补充单元测试"), false);
  assert.equal(isControlReminder("write a deployment guide for the service"), false);
});

test("candidate clipping keeps head and tail within the requested budget", () => {
  const raw = "HEAD" + "x".repeat(5000) + "TAIL";
  const clipped = clipCandidate(raw, 400);
  assert.ok(clipped.length <= 400, `length ${clipped.length}`);
  assert.equal(clipped.startsWith("HEAD"), true);
  assert.equal(clipped.endsWith("TAIL"), true);
  assert.equal(clipped.includes("\n...\n"), true);
  assert.equal(clipCandidate("short", 400), "short");
});

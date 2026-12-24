import test from "node:test";
import assert from "node:assert/strict";
import { createRequestScope } from "../request-scope.mjs";

test("request scope tracks budget and rejects new work after expiry", async () => {
  const scope = createRequestScope({ budgetMs: 25 });
  assert.equal(scope.active(), true);
  assert.ok(scope.remainingMs() > 0);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(scope.active(), false);
  assert.equal(scope.timedOut, true);
  assert.throws(() => scope.throwIfInactive(), /budget exhausted/);
  assert.throws(() => scope.beginAttempt({ timeoutMs: 10 }), /budget exhausted/);
  scope.dispose();
});

test("parent abort propagates to the scope and pending sleep", async () => {
  const parent = new AbortController();
  const scope = createRequestScope({ signal: parent.signal, budgetMs: 1000 });
  const pending = scope.sleep(500);
  parent.abort(new Error("client cancelled"));
  await assert.rejects(pending, /client cancelled/);
  assert.equal(scope.aborted, true);
  assert.throws(() => scope.throwIfInactive(), /client cancelled/);
  scope.dispose();
});

test("attempt scope times out independently and releases its timer", async () => {
  const scope = createRequestScope({ budgetMs: 1000 });
  const attempt = scope.beginAttempt({ timeoutMs: 20 });
  assert.equal(attempt.aborted, false);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(attempt.aborted, true);
  attempt.dispose();
  assert.equal(scope.aborted, false);
  scope.dispose();
});

test("dispose is idempotent and releases budget timer", async () => {
  const scope = createRequestScope({ budgetMs: 50 });
  scope.dispose();
  scope.dispose();
  assert.equal(scope.disposed, true);
  assert.equal(scope.aborted, true);
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.equal(scope.timedOut, false);
});

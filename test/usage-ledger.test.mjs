import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  usageFileOf, tokenTotalOf, usageFromRows, readUsage, seedUsage, recordUsage,
} from "../usage-ledger.mjs";

const midnight = new Date(2026, 5, 10).getTime();
const day = "2026-06-10";
const yesterday = "2026-06-09";
const row = { event: "stream_timing", promptTokens: 10, cachedTokens: 8, completionTokens: 3 };

function tempHome(t) {
  const home = mkdtempSync(join(tmpdir(), "armor-usage-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

test("token counts distinguish zero from missing input and reject invalid values", () => {
  assert.equal(tokenTotalOf(row), 13);
  assert.equal(tokenTotalOf({ ...row, promptTokens: 0 }), 3);
  assert.equal(tokenTotalOf({ ...row, promptTokens: null }), 11);
  assert.equal(tokenTotalOf({ cachedTokens: 4 }), 4);
  assert.equal(tokenTotalOf({}), 0);
  for (const value of [-1, Infinity, NaN, "invalid", true, [5]]) {
    assert.equal(tokenTotalOf({ ...row, promptTokens: value }), 3);
    assert.equal(tokenTotalOf({ cachedTokens: value, completionTokens: value }), 0);
  }
});

test("row summaries use local midnight and count only stream timings", () => {
  const start = Date.now();
  const summary = usageFromRows([
    { ...row, at: new Date(midnight - 1).toISOString() },
    { ...row, at: new Date(midnight).toISOString() },
    { event: "stream_timing", at: midnight / 1000, cachedTokens: 5 },
    { ...row, at: midnight, event: "other" },
    { ...row, at: "bad" },
  ], day);
  assert.ok(summary.updatedAt >= start && summary.updatedAt <= Date.now());
  assert.deepEqual(summary, { day, requests: 2, tokens: 18, updatedAt: summary.updatedAt });
});

test("recordUsage creates directories and persists cumulative counts by recording day", (t) => {
  const home = join(tempHome(t), "nested", "home");
  const file = usageFileOf(home);
  assert.equal(file, join(home, "usage.json"));
  assert.equal(readUsage(file, day), null);
  assert.equal(recordUsage(file, { ...row, event: "other" }, midnight), null);
  const first = recordUsage(file, row, midnight - 1);
  assert.deepEqual(first, { day: yesterday, tokens: 13, requests: 1, updatedAt: midnight - 1 });
  assert.equal(readUsage(file, day), null);
  for (let i = 0; i < 3; i++) {
    const result = recordUsage(file, { ...row, at: midnight - 1 }, midnight + i);
    assert.deepEqual(result, { day, tokens: 13 * (i + 1), requests: i + 1, updatedAt: midnight + i });
    assert.deepEqual(readUsage(file, day), result);
  }
  assert.deepEqual(readUsage(file, yesterday), first);
  const ledger = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(ledger.version, 1);
  assert.deepEqual(ledger.days[day], { tokens: 39, requests: 3, updatedAt: midnight + 2 });
});

test("seedUsage preserves both existing days and subsequent increments", (t) => {
  const file = usageFileOf(tempHome(t));
  const previous = recordUsage(file, row, midnight - 1);
  const seeded = seedUsage(file, { day, tokens: 50, requests: 4 });
  assert.ok(seeded.updatedAt > 0);
  assert.deepEqual(seedUsage(file, { day, tokens: 0, requests: 0 }), seeded);
  assert.deepEqual(readUsage(file, yesterday), previous);
  assert.deepEqual(recordUsage(file, row, midnight), { day, tokens: 63, requests: 5, updatedAt: midnight });
});

test("corrupt ledgers are unreadable until a new recording rebuilds them", (t) => {
  const file = usageFileOf(tempHome(t));
  writeFileSync(file, "{broken");
  assert.equal(readUsage(file, day), null);
  recordUsage(file, row, midnight);
  assert.deepEqual(readUsage(file, day), { day, tokens: 13, requests: 1, updatedAt: midnight });
});

test("unusable stored counters are zeroed before updates", (t) => {
  const file = usageFileOf(tempHome(t));
  writeFileSync(file, JSON.stringify({
    version: 1, days: {
      [day]: { tokens: -100, requests: "Infinity", updatedAt: "bad" },
    }
  }));
  assert.deepEqual(readUsage(file, day), { day, tokens: 0, requests: 0, updatedAt: 0 });
  assert.deepEqual(recordUsage(file, row, midnight), { day, tokens: 13, requests: 1, updatedAt: midnight });
});

test("inaccessible ledger paths return null without disturbing the blocking file", (t) => {
  const blocked = join(tempHome(t), "blocked");
  writeFileSync(blocked, "keep");
  const file = usageFileOf(blocked);
  assert.equal(readUsage(file, day), null);
  assert.equal(recordUsage(file, row, midnight), null);
  assert.equal(seedUsage(file, { day, tokens: 2, requests: 1 }), null);
  assert.equal(readFileSync(blocked, "utf8"), "keep");
});

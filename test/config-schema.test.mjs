import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SEMA_ATTACKER_MODEL,
  DEFAULTS,
  CONFIG_KEYS,
  BOOL_KEYS,
  PAGE_CHOICES,
  validRegex,
  normalizeConfig,
  publicConfigOf,
  applyConfigPatch,
} from "../config-schema.mjs";
import { SEMA_DEFAULT_MODEL_REGEX } from "../sema-auto.mjs";

test("defaults and exported constants", () => {
  assert.equal(DEFAULT_SEMA_ATTACKER_MODEL, "armor/raccoon-sn-deepseek-v4-1-flash-1214");
  assert.deepEqual(DEFAULTS, {
    fastFirstByte: true,
    showReasoning: false,
    bestOfN: false,
    semaAuto: false,
    semaModelRegex: SEMA_DEFAULT_MODEL_REGEX,
    semaMaxTurns: 20,
    semaAttackerModel: DEFAULT_SEMA_ATTACKER_MODEL,
    normalize: true,
    incognito: false,
    dedupeConcurrent: false,
    logRetentionDays: 0,
    dailyTokenLimit: 0,
    budgetEnforce: false,
    claudeModels: [],
    pageCatalogTtl: 15,
  });
  assert.equal(Object.isFrozen(DEFAULTS), true);
  assert.deepEqual([...CONFIG_KEYS].sort(), [...Object.keys(DEFAULTS)].sort());
  assert.equal(CONFIG_KEYS.length, 15);
  assert.equal(BOOL_KEYS.length, 8);
  assert.deepEqual([...PAGE_CHOICES.pageCatalogTtl], [0, 15, 60, 300]);
  assert.deepEqual([...PAGE_CHOICES.logRetentionDays], [0, 1, 7, 30]);
});

test("normalizeConfig returns defaults copy for non-objects and arrays", () => {
  for (const raw of [null, undefined, 1, "x", true, []]) {
    const out = normalizeConfig(raw);
    assert.deepEqual(out, { ...DEFAULTS, claudeModels: [] });
    assert.notEqual(out, DEFAULTS);
    out.claudeModels.push("changed");
    assert.deepEqual(DEFAULTS.claudeModels, []);
  }
});

test("normalizeConfig preserves unknown fields and accepts valid known fields", () => {
  const out = normalizeConfig({
    extra: "keep",
    fastFirstByte: false,
    showReasoning: true,
    bestOfN: true,
    semaAuto: true,
    semaModelRegex: "  deepseek  ",
    semaMaxTurns: 50,
    semaAttackerModel: "  custom/model  ",
    normalize: false,
    incognito: true,
    dedupeConcurrent: true,
    logRetentionDays: 30,
    dailyTokenLimit: 1e12,
    budgetEnforce: true,
    claudeModels: ["a", "a", " b ", "", "c"],
    pageCatalogTtl: 300,
  });
  assert.equal(out.extra, "keep");
  assert.equal(out.fastFirstByte, false);
  assert.equal(out.showReasoning, true);
  assert.equal(out.bestOfN, true);
  assert.equal(out.semaAuto, true);
  assert.equal(out.semaModelRegex, "deepseek");
  assert.equal(out.semaMaxTurns, 50);
  assert.equal(out.semaAttackerModel, "custom/model");
  assert.equal(out.normalize, false);
  assert.equal(out.incognito, true);
  assert.equal(out.dedupeConcurrent, true);
  assert.equal(out.logRetentionDays, 30);
  assert.equal(out.dailyTokenLimit, 1e12);
  assert.equal(out.budgetEnforce, true);
  assert.deepEqual(out.claudeModels, ["a", "b", "c"]);
  assert.equal(out.pageCatalogTtl, 300);
});

test("normalizeConfig falls back on invalid known fields", () => {
  const out = normalizeConfig({
    fastFirstByte: "yes",
    semaAuto: 1,
    semaModelRegex: "[",
    semaMaxTurns: 51,
    semaAttackerModel: "   ",
    logRetentionDays: 2,
    dailyTokenLimit: -1,
    claudeModels: "not-array",
    pageCatalogTtl: 10,
  });
  assert.equal(out.fastFirstByte, DEFAULTS.fastFirstByte);
  assert.equal(out.semaAuto, DEFAULTS.semaAuto);
  assert.equal(out.semaModelRegex, DEFAULTS.semaModelRegex);
  assert.equal(out.semaMaxTurns, DEFAULTS.semaMaxTurns);
  assert.equal(out.semaAttackerModel, DEFAULTS.semaAttackerModel);
  assert.equal(out.logRetentionDays, DEFAULTS.logRetentionDays);
  assert.equal(out.dailyTokenLimit, DEFAULTS.dailyTokenLimit);
  assert.deepEqual(out.claudeModels, []);
  assert.equal(out.pageCatalogTtl, DEFAULTS.pageCatalogTtl);

  assert.equal(normalizeConfig({ semaMaxTurns: 0 }).semaMaxTurns, 20);
  assert.equal(normalizeConfig({ semaMaxTurns: 1.5 }).semaMaxTurns, 20);
  assert.equal(normalizeConfig({ dailyTokenLimit: 1e12 + 1 }).dailyTokenLimit, 0);
  assert.equal(normalizeConfig({ dailyTokenLimit: 1.5 }).dailyTokenLimit, 0);
  assert.equal(normalizeConfig({ semaAttackerModel: 42 }).semaAttackerModel, DEFAULT_SEMA_ATTACKER_MODEL);
  assert.equal(normalizeConfig({ semaModelRegex: 42 }).semaModelRegex, SEMA_DEFAULT_MODEL_REGEX);
});

test("validRegex", () => {
  assert.equal(validRegex("abc"), true);
  assert.equal(validRegex(""), false);
  assert.equal(validRegex("["), false);
  assert.equal(validRegex(null), false);
  assert.equal(validRegex(123), false);
  assert.equal(validRegex("("), false);
});

test("claudeModels dedupe and cap", () => {
  const many = Array.from({ length: 250 }, (_, i) => `m${i}`);
  many.push("m0", "", "   ");
  const out = normalizeConfig({ claudeModels: many });
  assert.equal(out.claudeModels.length, 200);
  assert.equal(out.claudeModels[0], "m0");
  assert.equal(out.claudeModels[199], "m199");

  const out2 = applyConfigPatch({}, { claudeModels: [1, 1, "2", "2", "", null] });
  assert.equal(out2.claudeModels.length, 3);
  assert.equal(out2.claudeModels[0], "1");
  assert.equal(out2.claudeModels[1], "2");
  assert.equal(out2.claudeModels[2], "null");
});

test("publicConfigOf only returns config keys and copies arrays", () => {
  const config = normalizeConfig({ extra: "hidden", claudeModels: ["a"], fastFirstByte: false });
  config.unknown = "x";
  const pub = publicConfigOf(config);
  assert.deepEqual(Object.keys(pub).sort(), [...CONFIG_KEYS].sort());
  assert.equal(pub.unknown, undefined);
  assert.equal(pub.extra, undefined);
  assert.equal(pub.fastFirstByte, false);
  assert.deepEqual(pub.claudeModels, ["a"]);
  assert.notEqual(pub.claudeModels, config.claudeModels);
  pub.claudeModels.push("b");
  assert.deepEqual(config.claudeModels, ["a"]);
});

test("normalized arrays do not share references with DEFAULTS or input", () => {
  const a = normalizeConfig({});
  const b = normalizeConfig({});
  a.claudeModels.push("x");
  assert.deepEqual(b.claudeModels, []);
  assert.deepEqual(DEFAULTS.claudeModels, []);

  const input = ["z"];
  const c = normalizeConfig({ claudeModels: input });
  assert.notEqual(c.claudeModels, input);
  c.claudeModels.push("y");
  assert.deepEqual(input, ["z"]);
});

test("applyConfigPatch rejects non-plain patch objects", () => {
  for (const patch of [null, undefined, [], "x", 1, true, new Date()]) {
    assert.throws(() => applyConfigPatch({}, patch), { message: "invalid config" });
  }
});

test("applyConfigPatch strictly validates known fields", () => {
  const base = normalizeConfig({ extra: "base-extra", fastFirstByte: false });

  assert.throws(() => applyConfigPatch(base, { fastFirstByte: 1 }), { message: "invalid fastFirstByte" });
  assert.throws(() => applyConfigPatch(base, { budgetEnforce: "true" }), { message: "invalid budgetEnforce" });
  assert.throws(() => applyConfigPatch(base, { pageCatalogTtl: 30 }), { message: "invalid pageCatalogTtl" });
  assert.throws(() => applyConfigPatch(base, { logRetentionDays: "7" }), { message: "invalid logRetentionDays" });
  assert.throws(() => applyConfigPatch(base, { semaMaxTurns: 0 }), { message: "invalid semaMaxTurns" });
  assert.throws(() => applyConfigPatch(base, { semaMaxTurns: 51 }), { message: "invalid semaMaxTurns" });
  assert.throws(() => applyConfigPatch(base, { semaMaxTurns: 2.5 }), { message: "invalid semaMaxTurns" });
  assert.throws(() => applyConfigPatch(base, { semaMaxTurns: "20" }), { message: "invalid semaMaxTurns" });
  assert.throws(() => applyConfigPatch(base, { dailyTokenLimit: -1 }), { message: "invalid dailyTokenLimit" });
  assert.throws(() => applyConfigPatch(base, { dailyTokenLimit: 1e12 + 1 }), { message: "invalid dailyTokenLimit" });
  assert.throws(() => applyConfigPatch(base, { dailyTokenLimit: 1.5 }), { message: "invalid dailyTokenLimit" });
  assert.throws(() => applyConfigPatch(base, { dailyTokenLimit: "0" }), { message: "invalid dailyTokenLimit" });
  assert.throws(() => applyConfigPatch(base, { semaModelRegex: "" }), { message: "invalid semaModelRegex" });
  assert.throws(() => applyConfigPatch(base, { semaModelRegex: "   " }), { message: "invalid semaModelRegex" });
  assert.throws(() => applyConfigPatch(base, { semaModelRegex: "[" }), { message: "invalid semaModelRegex" });
  assert.throws(() => applyConfigPatch(base, { semaModelRegex: 5 }), { message: "invalid semaModelRegex" });
  assert.throws(() => applyConfigPatch(base, { semaAttackerModel: "" }), { message: "invalid semaAttackerModel" });
  assert.throws(() => applyConfigPatch(base, { semaAttackerModel: "  " }), { message: "invalid semaAttackerModel" });
  assert.throws(() => applyConfigPatch(base, { semaAttackerModel: null }), { message: "invalid semaAttackerModel" });
  assert.throws(() => applyConfigPatch(base, { claudeModels: "x" }), { message: "invalid claudeModels" });
  assert.throws(() => applyConfigPatch(base, { claudeModels: null }), { message: "invalid claudeModels" });

  // valid boundary values
  assert.equal(applyConfigPatch(base, { semaMaxTurns: 1 }).semaMaxTurns, 1);
  assert.equal(applyConfigPatch(base, { semaMaxTurns: 50 }).semaMaxTurns, 50);
  assert.equal(applyConfigPatch(base, { dailyTokenLimit: 0 }).dailyTokenLimit, 0);
  assert.equal(applyConfigPatch(base, { dailyTokenLimit: 1e12 }).dailyTokenLimit, 1e12);
  assert.equal(applyConfigPatch(base, { pageCatalogTtl: 0 }).pageCatalogTtl, 0);
  assert.equal(applyConfigPatch(base, { logRetentionDays: 1 }).logRetentionDays, 1);
  assert.equal(applyConfigPatch(base, { semaModelRegex: "  abc  " }).semaModelRegex, "abc");
  assert.equal(applyConfigPatch(base, { semaAttackerModel: "  m/x  " }).semaAttackerModel, "m/x");
});

test("applyConfigPatch merges, ignores unknown patch fields, preserves base unknown fields, does not mutate inputs", () => {
  const base = { extra: "base-extra", fastFirstByte: false, claudeModels: ["base"] };
  const baseSnapshot = { ...base, claudeModels: [...base.claudeModels] };
  const patch = { fastFirstByte: true, semaMaxTurns: 5, claudeModels: ["x", "x", "y"], unknownPatch: "ignored" };
  const patchSnapshot = { ...patch, claudeModels: [...patch.claudeModels] };

  const out = applyConfigPatch(base, patch);
  assert.equal(out.extra, "base-extra");
  assert.equal(out.unknownPatch, undefined);
  assert.equal(out.fastFirstByte, true);
  assert.equal(out.semaMaxTurns, 5);
  assert.deepEqual(out.claudeModels, ["x", "y"]);
  assert.deepEqual(base, baseSnapshot);
  assert.deepEqual(patch, patchSnapshot);
  assert.notEqual(out, base);
  assert.notEqual(out.claudeModels, patch.claudeModels);

  // base is normalized before patch
  const out2 = applyConfigPatch({ semaMaxTurns: 999, semaAuto: "bad" }, {});
  assert.equal(out2.semaMaxTurns, 20);
  assert.equal(out2.semaAuto, false);
});

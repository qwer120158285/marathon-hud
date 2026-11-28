/**
 * 淡入淡出（#40）的配置层与 alpha 计算。
 *
 * 期望值来源：
 * - GLOSSARY「淡入淡出」：只作用于 HUD alpha，区间外始终完全透明；
 * - Q36 / ADR-0006 修订 2：毫秒配置、默认 2000、线性 alpha、两端独立开关且默认关闭、
 *   淡入锚定区间起点、淡出锚定终点、两端系数相乘且未启用端为 1、
 *   任一端超过有效区间一半时截断并提示；
 * - 下面所有数字都是手算的具体值（区间 0–2000 ms、淡入 500 ms：t=250 → 0.5 …），
 *   不用被测函数反推。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  FADE_DEFAULT_MS,
  formatFadeSummary,
  normalizeFade,
  resolveFade,
  fadeAlphaAt,
  isWithinHudInterval,
} from '../shared/fade.js';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

/** 有效区间 0–2000 ms：半区间 1000 ms。 */
const INTERVAL = { startMs: 0, endMs: 2000 };

test('默认时长 2000 ms；毫秒只要求正整数，不设单端绝对上限', () => {
  assert.equal(FADE_DEFAULT_MS, 2000);

  const schema = JSON.parse(
    readFileSync(path.join(REPO_ROOT, 'docs/schema/project.schema.json'), 'utf8'),
  );
  const msSchema = schema.$defs.fadeSide.properties.ms;
  assert.equal(msSchema.minimum, 1, '毫秒仍须至少 1 ms');
  assert.equal(msSchema.type, 'integer', '毫秒仍须是整数');
  assert.equal(msSchema.maximum, undefined, '规格只要求超半区间截断，不得设单端绝对上限');
});

test('缺 fade 配置：两端关闭、系数 1，alpha 在区间内恒为 1', () => {
  const resolved = resolveFade({ fade: undefined, interval: INTERVAL });
  assert.deepEqual(resolved.warnings, []);
  assert.equal(resolved.in.enabled, false);
  assert.equal(resolved.out.enabled, false);
  assert.equal(resolved.in.effectiveMs, 0);
  assert.equal(resolved.out.effectiveMs, 0);

  for (const timeMs of [0, 500, 1000, 2000]) {
    assert.equal(fadeAlphaAt({ timeMs, interval: INTERVAL, resolvedFade: resolved }), 1);
  }
});

test('只开淡入：起点 0 线性升到 500 ms 后恒 1', () => {
  const resolved = resolveFade({ fade: { in: { enabled: true, ms: 500 } }, interval: INTERVAL });
  assert.deepEqual(resolved.warnings, []);
  assert.equal(resolved.in.enabled, true);
  assert.equal(resolved.in.effectiveMs, 500);
  assert.equal(resolved.in.truncated, false);
  assert.equal(resolved.out.enabled, false);

  const alphaAt = (timeMs) => fadeAlphaAt({ timeMs, interval: INTERVAL, resolvedFade: resolved });
  assert.equal(alphaAt(0), 0);
  assert.equal(alphaAt(250), 0.5);
  assert.equal(alphaAt(500), 1);
  assert.equal(alphaAt(1500), 1);
  // 淡出未启用：终点 alpha 仍为 1（淡出端系数视为 1）。
  assert.equal(alphaAt(2000), 1);
});

test('只开淡出：终点前 500 ms 线性降到 0，起点不受影响', () => {
  const resolved = resolveFade({ fade: { out: { enabled: true, ms: 500 } }, interval: INTERVAL });
  assert.deepEqual(resolved.warnings, []);
  assert.equal(resolved.in.enabled, false);
  assert.equal(resolved.out.effectiveMs, 500);

  const alphaAt = (timeMs) => fadeAlphaAt({ timeMs, interval: INTERVAL, resolvedFade: resolved });
  assert.equal(alphaAt(0), 1);
  assert.equal(alphaAt(1500), 1);
  assert.equal(alphaAt(1750), 0.5);
  assert.equal(alphaAt(2000), 0);
});

test('两端都开：重叠区两端系数相乘（500 × 500 的中点各为 0.5 → 0.25）', () => {
  const resolved = resolveFade({
    fade: { in: { enabled: true, ms: 500 }, out: { enabled: true, ms: 500 } },
    interval: INTERVAL,
  });
  assert.deepEqual(resolved.warnings, []);

  const alphaAt = (timeMs) => fadeAlphaAt({ timeMs, interval: INTERVAL, resolvedFade: resolved });
  assert.equal(alphaAt(0), 0);
  assert.equal(alphaAt(250), 0.5);
  assert.equal(alphaAt(500), 1);
  assert.equal(alphaAt(1000), 1);
  assert.equal(alphaAt(1750), 0.5);
  assert.equal(alphaAt(2000), 0);
});

test('区间外透明优先于淡入淡出：区间外的时刻 alpha 为 0', () => {
  const resolved = resolveFade({
    fade: { in: { enabled: true, ms: 500 }, out: { enabled: true, ms: 500 } },
    interval: INTERVAL,
  });
  assert.equal(fadeAlphaAt({ timeMs: -1, interval: INTERVAL, resolvedFade: resolved }), 0);
  assert.equal(fadeAlphaAt({ timeMs: 2001, interval: INTERVAL, resolvedFade: resolved }), 0);
});

test('5 分钟区间配 100 s 淡入：配置合法且不截断（规格内，不应被绝对上限拒绝）', () => {
  const interval = { startMs: 0, endMs: 300000 };
  const resolved = resolveFade({ fade: { in: { enabled: true, ms: 100000 } }, interval });
  // 100000 < 半区间 150000：只有「超半区间」才截断，这条配置在规格内完全合法。
  assert.deepEqual(resolved.warnings, []);
  assert.equal(resolved.in.truncated, false);
  assert.equal(resolved.in.effectiveMs, 100000);
});

test('5 分钟区间配 200 s 淡入：截断到半区间 150000 ms 并提示', () => {
  const interval = { startMs: 0, endMs: 300000 };
  const resolved = resolveFade({ fade: { in: { enabled: true, ms: 200000 } }, interval });
  assert.equal(resolved.in.truncated, true);
  assert.equal(resolved.in.ms, 200000);
  assert.equal(resolved.in.effectiveMs, 150000);
  assert.equal(resolved.warnings.length, 1);
  assert.match(resolved.warnings[0], /超过 HUD 有效区间一半（150000 ms），已截断为 150000 ms/);
});

test('区间判断只有一处定义：isWithinHudInterval 是闭区间，fadeAlphaAt 与它同口径', () => {
  const resolved = resolveFade({
    fade: { in: { enabled: true, ms: 500 }, out: { enabled: true, ms: 500 } },
    interval: INTERVAL,
  });

  // 期望值来自 GLOSSARY「HUD 有效区间」：首末采样点本身落在区间内，区间边界两侧对称。
  const cases = [
    { timeMs: -1, inside: false },
    { timeMs: 0, inside: true },
    { timeMs: 1, inside: true },
    { timeMs: 1999, inside: true },
    { timeMs: 2000, inside: true },
    { timeMs: 2001, inside: false },
  ];
  for (const { timeMs, inside } of cases) {
    assert.equal(isWithinHudInterval({ timeMs, interval: INTERVAL }), inside, `t=${timeMs} 区间判定`);
    // 区间外 alpha 必须为 0；区间内 alpha 只由两端系数决定，绝不再判一次边界。
    if (!inside) assert.equal(fadeAlphaAt({ timeMs, interval: INTERVAL, resolvedFade: resolved }), 0);
  }

  // 区间起点、启用淡入：仍在区间内，但 alpha 为 0（渐显的第一刻）。
  assert.equal(isWithinHudInterval({ timeMs: 0, interval: INTERVAL }), true);
  assert.equal(fadeAlphaAt({ timeMs: 0, interval: INTERVAL, resolvedFade: resolved }), 0);

  // 没有时间轴的路径：谓词视为始终有效，alpha 恒 1（两端关闭）。
  assert.equal(isWithinHudInterval({ timeMs: 99999, interval: null }), true);
  assert.equal(
    fadeAlphaAt({ timeMs: 99999, interval: null, resolvedFade: resolveFade({ fade: null, interval: null }) }),
    1,
  );
});

test('未配置毫秒时取默认 2000 ms', () => {
  const resolved = resolveFade({ fade: { in: { enabled: true } }, interval: null });
  assert.equal(resolved.in.ms, 2000);
  assert.equal(resolved.in.effectiveMs, 2000);
  assert.deepEqual(normalizeFade({ in: { enabled: true } }), {
    in: { enabled: true, ms: 2000 },
    out: { enabled: false, ms: 2000 },
  });
});

test('超过半区间截断：区间 1000 ms、淡入 800 ms → 实际 500 ms 并给出提示', () => {
  const resolved = resolveFade({
    fade: { in: { enabled: true, ms: 800 } },
    interval: { startMs: 0, endMs: 1000 },
  });
  assert.equal(resolved.in.ms, 800, '配置值原样保留，便于报告里说明截断来源');
  assert.equal(resolved.in.effectiveMs, 500);
  assert.equal(resolved.in.truncated, true);
  assert.equal(resolved.warnings.length, 1);
  assert.match(resolved.warnings[0], /淡入时长 800 ms/);
  assert.match(resolved.warnings[0], /截断/);

  // 实际效果等于 500 ms：t=250 → 0.5，t=500 → 1。
  const interval = { startMs: 0, endMs: 1000 };
  assert.equal(fadeAlphaAt({ timeMs: 250, interval, resolvedFade: resolved }), 0.5);
  assert.equal(fadeAlphaAt({ timeMs: 500, interval, resolvedFade: resolved }), 1);
});

test('恰好等于半区间不截断、不提示', () => {
  const resolved = resolveFade({
    fade: { out: { enabled: true, ms: 500 } },
    interval: { startMs: 0, endMs: 1000 },
  });
  assert.equal(resolved.out.truncated, false);
  assert.equal(resolved.out.effectiveMs, 500);
  assert.deepEqual(resolved.warnings, []);
});

test('报告文案：未启用时明确写「未启用」，截断时写清实际生效时长', () => {
  const disabled = resolveFade({ fade: null, interval: INTERVAL });
  const summary = formatFadeSummary(disabled);
  assert.match(summary, /淡入 未启用/);
  assert.match(summary, /淡出 未启用/);

  const enabled = resolveFade({ fade: { in: { enabled: true, ms: 500 } }, interval: INTERVAL });
  assert.match(formatFadeSummary(enabled), /淡入 500 ms/);
  assert.match(formatFadeSummary(enabled), /淡出 未启用/);

  const truncated = resolveFade({
    fade: { out: { enabled: true, ms: 800 } },
    interval: { startMs: 0, endMs: 1000 },
  });
  const truncatedSummary = formatFadeSummary(truncated);
  assert.match(truncatedSummary, /淡出 500 ms/);
  assert.match(truncatedSummary, /截断/);
});

// ---------------------------------------------------------------------------
// 配置契约：Schema 是唯一来源，CLI 与编辑器共用同一个校验实现
// ---------------------------------------------------------------------------
import { loadSchema, validateProject } from '../cli/project.mjs';
import { readValidProject } from './helpers/cli.mjs';

test('合法 fade 配置通过 Schema 与语义校验', () => {
  const project = readValidProject();
  project.fade = { in: { enabled: true, ms: 500 }, out: { enabled: false } };
  assert.deepEqual(validateProject(project, loadSchema()), []);
});

test('老工程没有 fade 字段仍然合法（两端视为关闭）', () => {
  const project = readValidProject();
  assert.equal(Object.hasOwn(project, 'fade'), false);
  assert.deepEqual(validateProject(project, loadSchema()), []);
  assert.deepEqual(normalizeFade(project.fade), {
    in: { enabled: false, ms: 2000 },
    out: { enabled: false, ms: 2000 },
  });
});

test('非法 fade 配置逐条被拒：越界、非整数、类型错误与未知字段', () => {
  const cases = [
    { fade: { in: { enabled: true, ms: 0 } }, pattern: /fade\.in\.ms 不能小于 1/ },
    { fade: { in: { enabled: true, ms: -50 } }, pattern: /fade\.in\.ms 不能小于 1/ },
    { fade: { in: { enabled: true, ms: 2000.5 } }, pattern: /fade\.in\.ms 必须是整数/ },
    { fade: { out: { enabled: 'yes' } }, pattern: /fade\.out\.enabled 必须是布尔值/ },
    { fade: { out: { ms: 500 } }, pattern: /fade\.out\.enabled 是必填字段/ },
    { fade: { in: { enabled: true, curve: 'ease' } }, pattern: /fade\.in\.curve 是未知字段/ },
    { fade: [], pattern: /fade 必须是对象/ },
  ];

  for (const { fade, pattern } of cases) {
    const project = readValidProject();
    project.fade = fade;
    const errors = validateProject(project, loadSchema());
    assert.ok(
      errors.some((message) => pattern.test(message)),
      `配置 ${JSON.stringify(fade)} 应报错，实际：${JSON.stringify(errors)}`,
    );
  }
});

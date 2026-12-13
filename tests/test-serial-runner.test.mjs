import test from 'node:test';
import assert from 'node:assert/strict';

import {
  collectFiles,
  formatDuration,
  parseArgs,
  readCounts,
} from '../scripts/run-tests-serial.mjs';

// 这些用例覆盖串行运行器的纯逻辑（参数、文件发现、TAP 计数）。
// 真实的子进程调度不在单测里跑：那样等于在测试里再跑一遍测试，且会撞上沙箱删除预算。

test('默认参数：全跑、不 bail、预算耗尽即停、超时 900 s', () => {
  const options = parseArgs([]);

  assert.equal(options.list, false);
  assert.equal(options.bail, false);
  assert.equal(options.stopOnEnv, true);
  assert.equal(options.timeoutSec, 900);
  assert.deepEqual(options.filters, []);
  assert.deepEqual(options.excludes, []);
  assert.equal(options.from, null);
  assert.equal(options.jsonPath, null);
});

test('--filter 可重复、按子串匹配；--no-stop 关掉预算收敛', () => {
  const options = parseArgs(['--filter', 'browser', '--filter', 'golden', '--no-stop']);

  assert.deepEqual(options.filters, ['browser', 'golden']);
  assert.equal(options.stopOnEnv, false);
});

test('非法参数一律报错，不静默降级', () => {
  assert.throws(() => parseArgs(['--nope']), /未知参数/);
  assert.throws(() => parseArgs(['--filter']), /缺少取值/);
  assert.throws(() => parseArgs(['--timeout', '0']), /正整数秒/);
  assert.throws(() => parseArgs(['--timeout', 'abc']), /正整数秒/);
});

test('文件发现：只收 tests 顶层的 *.test.mjs，按名排序，且包含自身', () => {
  const files = collectFiles({ filters: [], excludes: [], from: null });

  assert.ok(files.length >= 70, `用例文件应成规模，实际 ${files.length}`);
  assert.ok(files.every((file) => /^tests\/[^/]+\.test\.mjs$/.test(file)));
  assert.deepEqual(files, [...files].sort());
  assert.ok(files.includes('tests/test-serial-runner.test.mjs'));
  assert.ok(!files.includes('tests/golden-browser.mjs'));
});

test('--from 从指定文件起着，含该文件；找不到就报错', () => {
  const all = collectFiles({ filters: [], excludes: [], from: null });
  const files = collectFiles({ filters: [], excludes: [], from: 'tests/layout.test.mjs' });
  const start = all.indexOf('tests/layout.test.mjs');

  assert.equal(files[0], 'tests/layout.test.mjs');
  assert.deepEqual(files, all.slice(start));
  assert.throws(
    () => collectFiles({ filters: [], excludes: [], from: 'tests/不存在.test.mjs' }),
    /不在本次范围里/,
  );
});

test('--filter 与 --exclude 同时生效，且不改变剩余文件的原始顺序', () => {
  const selected = collectFiles({ filters: ['editor'], excludes: ['browser'], from: null });

  assert.ok(selected.length > 0);
  assert.ok(selected.every((file) => file.includes('editor') && !file.includes('browser')));
  const all = collectFiles({ filters: [], excludes: [], from: null });
  const positions = selected.map((file) => all.indexOf(file));
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
});

test('TAP 汇总行解析出 tests/pass/fail；缺失时为 null', () => {
  const output = ['# Subtest: x', 'ok 1 - x', '1..1', '# tests 8', '# pass 7', '# fail 1', '# duration_ms 71'].join('\n');

  assert.deepEqual(readCounts(output), { total: 8, pass: 7, fail: 1 });
  assert.deepEqual(readCounts('什么都没有'), { total: null, pass: null, fail: null });
});

test('时长格式化：分界线在 60 s', () => {
  assert.equal(formatDuration(400), '0.4s');
  assert.equal(formatDuration(59_400), '59.4s');
  assert.equal(formatDuration(65_000), '1m 05s');
  assert.equal(formatDuration(2_506_000), '41m 46s');
});

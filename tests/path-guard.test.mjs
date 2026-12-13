/**
 * 路径守卫的单元测试：通过公开函数断言判定结果与错误形状，不碰内部实现。
 *
 * 守卫供后续素材 / 渲染端点与 /api/project 共用：支持多个授权根目录，
 * 且词法归一化与 realpath 双重判定，防止符号链接逃逸。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createPathGuard } from '../editor/path-guard.mjs';
import { removeQuietly } from './helpers/cleanup.mjs';

/** 构造两个授权根 + 一个授权外目录，回调结束后清理。 */
function withRoots(t, run) {
  const base = mkdtempSync(path.join(tmpdir(), 'hud-guard-'));
  const first = path.join(base, 'first');
  const second = path.join(base, 'second');
  const outside = path.join(base, 'outside');
  for (const dir of [first, second, outside]) mkdirSync(dir);
  t.after(() => removeQuietly(t, base));
  writeFileSync(path.join(first, 'inside.txt'), 'inside');
  writeFileSync(path.join(second, 'other.txt'), 'other');
  writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  return run({ base, first, second, outside });
}

test('授权根目录内的相对路径命中', (t) => {
  withRoots(t, ({ first }) => {
    const result = createPathGuard([first]).resolve('inside.txt');
    assert.equal(result.ok, true);
    assert.equal(result.absolutePath, path.resolve(first, 'inside.txt'));
    assert.equal(result.relativePath, 'inside.txt');
  });
});

test('.. 归一化后落在授权根之外被拒绝', (t) => {
  withRoots(t, ({ first }) => {
    const result = createPathGuard([first]).resolve('../outside/secret.txt');
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
    assert.match(result.message, /越界/);
  });
});

test('绝对路径被拒绝', (t) => {
  withRoots(t, ({ first }) => {
    const guard = createPathGuard([first]);
    for (const requested of [path.join(first, 'inside.txt'), '/etc/passwd', 'C:\\secret\\file.txt']) {
      const result = guard.resolve(requested);
      assert.equal(result.ok, false, requested);
      assert.equal(result.status, 400, requested);
    }
  });
});

test('符号链接指向授权根之外被拒绝', (t) => {
  withRoots(t, ({ first, outside }) => {
    symlinkSync(path.join(outside, 'secret.txt'), path.join(first, 'escape.txt'));
    const result = createPathGuard([first]).resolve('escape.txt');
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
    assert.match(result.message, /越界|真实路径/);
  });
});

test('路径落在任一授权根内即命中', (t) => {
  withRoots(t, ({ first, second }) => {
    const guard = createPathGuard([first, second]);
    assert.equal(guard.resolve('inside.txt').ok, true);
    assert.equal(guard.resolve('other.txt').ok, true);
  });
});

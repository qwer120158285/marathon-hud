/**
 * Phase 0 / ADR-0026 决策 6/8：任务监管与清理。
 *
 * 期望值来源：
 * - 3D 进程退出、FFmpeg 提前退出、管道断开、取消四种故障，都必须：
 *   (a) 任务以失败/取消终止（不悬挂、不写半成品到目标成片）；
 *   (b) 渲染器与编码器都被关闭（进程组清理）；
 *   (c) 已有目标成片保持不变；本次临时成片被清理。
 * - 成功路径：校验通过后才原子替换目标成片。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createFrameSpec } from '../modules/race-3d/frame-spec.mjs';
import { runPhase0Render, Phase0RenderError } from '../modules/race-3d/supervision.mjs';
import { tempOutputPath } from '../cli/output-file.mjs';

const SPEC = createFrameSpec({ width: 8, height: 8, fps: 30, totalFrames: 3 });

function makeEncoder(overrides = {}) {
  return {
    sink: { write: () => true },
    finish: async () => {},
    abort: () => {},
    exited: false,
    ...overrides,
  };
}

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), 'race3d-sup-'));
  const outputPath = path.join(dir, 'out.mp4');
  writeFileSync(outputPath, 'OLD-FINISHED-VIDEO');
  return { dir, outputPath };
}

test('成功路径：渲染完成、校验通过后原子替换目标成片，两个进程都关闭', async () => {
  const { dir, outputPath } = setup();
  try {
    let rendererClosed = false;
    let encoderFinished = false;
    const probe = () => ({ width: 8, height: 8, frames: 3, durationSec: 0.1 });
    const result = await runPhase0Render({
      spec: SPEC,
      outputPath,
      rendererFactory: () => ({
        renderFrame: () => Buffer.alloc(SPEC.bytesPerFrame),
        close: async () => { rendererClosed = true; },
      }),
      encoderFactory: () => makeEncoder({
        // 真编码器会把成片写进临时路径；假编码器在这里模拟这一步。
        finish: async () => { encoderFinished = true; writeFileSync(tempOutputPath(outputPath), 'NEW-VIDEO'); },
      }),
      probe,
    });
    assert.equal(result.ok, true);
    assert.equal(readFileSync(outputPath, 'utf8'), 'NEW-VIDEO');
    assert.equal(rendererClosed, true);
    assert.equal(encoderFinished, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('3D 进程退出（renderFrame 抛错）：任务失败、编码器被 abort、目标成片不变', async () => {
  const { dir, outputPath } = setup();
  try {
    let aborted = false;
    await assert.rejects(
      runPhase0Render({
        spec: SPEC,
        outputPath,
        rendererFactory: () => ({
          renderFrame: () => { throw new Error('3D renderer exited'); },
          close: async () => {},
        }),
        encoderFactory: () => makeEncoder({ abort: () => { aborted = true; } }),
        probe: () => ({}),
      }),
      /3D renderer exited/,
    );
    assert.equal(aborted, true, '编码器必须被中止');
    assert.equal(readFileSync(outputPath, 'utf8'), 'OLD-FINISHED-VIDEO');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FFmpeg 提前退出（finish 抛错）：任务失败、渲染器被关闭、目标成片不变', async () => {
  const { dir, outputPath } = setup();
  try {
    let rendererClosed = false;
    await assert.rejects(
      runPhase0Render({
        spec: SPEC,
        outputPath,
        rendererFactory: () => ({
          renderFrame: () => Buffer.alloc(SPEC.bytesPerFrame),
          close: async () => { rendererClosed = true; },
        }),
        encoderFactory: () => makeEncoder({
          finish: async () => { throw new Error('FFmpeg early exit'); },
        }),
        probe: () => ({}),
      }),
      /FFmpeg early exit/,
    );
    assert.equal(rendererClosed, true);
    assert.equal(readFileSync(outputPath, 'utf8'), 'OLD-FINISHED-VIDEO');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('取消已签名：渲染被中断、两个进程都清理、目标成片不变', async () => {
  const { dir, outputPath } = setup();
  try {
    const controller = new AbortController();
    let rendererClosed = false;
    let aborted = false;
    const pending = runPhase0Render({
      spec: SPEC,
      outputPath,
      signal: controller.signal,
      rendererFactory: () => ({
        renderFrame: () => Buffer.alloc(SPEC.bytesPerFrame),
        close: async () => { rendererClosed = true; },
      }),
      encoderFactory: () => makeEncoder({ abort: () => { aborted = true; } }),
      probe: () => ({}),
    });
    controller.abort(new Error('cancelled by user'));
    await assert.rejects(pending, Phase0RenderError);
    assert.equal(rendererClosed, true);
    assert.equal(aborted, true);
    assert.equal(readFileSync(outputPath, 'utf8'), 'OLD-FINISHED-VIDEO');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('finish 成功后 probe 校验失败：临时成片仍被清理，目标成片不变', async () => {
  // 回归：曾经 rendered=true 在 finish 后置位，probe 抛错时 finally 跳过清理，
  // 导致半成品残留在磁盘上。只有原子提交成功才算落盘。
  const { dir, outputPath } = setup();
  const tempPath = tempOutputPath(outputPath);
  try {
    await assert.rejects(
      runPhase0Render({
        spec: SPEC,
        outputPath,
        rendererFactory: () => ({
          renderFrame: () => Buffer.alloc(SPEC.bytesPerFrame),
          close: async () => {},
        }),
        encoderFactory: () => makeEncoder({
          finish: async () => { writeFileSync(tempPath, 'BAD-VIDEO'); },
        }),
        probe: () => { throw new Error('probe 校验失败'); },
      }),
      /probe 校验失败/,
    );
    const leftovers = readdirSync(dir).filter((name) => name.includes('partial'));
    assert.deepEqual(leftovers, [], 'finish 后失败也必须清掉临时成片');
    assert.equal(readFileSync(outputPath, 'utf8'), 'OLD-FINISHED-VIDEO');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('临时成片在失败后被清理，不留下半成品', async () => {
  const { dir, outputPath } = setup();
  try {
    await assert.rejects(
      runPhase0Render({
        spec: SPEC,
        outputPath,
        rendererFactory: () => ({
          renderFrame: () => { throw new Error('boom'); },
          close: async () => {},
        }),
        encoderFactory: () => makeEncoder(),
        probe: () => ({}),
      }),
      /boom/,
    );
    const leftovers = readdirSync(dir).filter((name) => name.includes('partial'));
    assert.deepEqual(leftovers, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

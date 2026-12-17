/**
 * 接缝 4b：合成编排器（先红后绿）。
 * 双流逐帧叠加 → 单路 sink；进度只在帧入 sink 后发；取消/失败清两端、不破坏旧成片。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  runComposition,
  CompositionError,
} from '../modules/race-3d/compose/orchestrator.mjs';
import { createCompositionPlan } from '../modules/race-3d/compose/composite.mjs';
import { tempOutputPath } from '../cli/output-file.mjs';

const PLAN = createCompositionPlan({
  width: 4, height: 4, fps: 30, totalFrames: 3,
  streams: {
    scene: { width: 4, height: 4, fps: 30, pixelFormat: 'rgba' },
    hud: { width: 4, height: 4, fps: 30, pixelFormat: 'rgba' },
  },
});

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), 'race3d-comp-'));
  const outputPath = path.join(dir, 'out.mp4');
  writeFileSync(outputPath, 'OLD-VIDEO');
  return { dir, outputPath };
}

function factories(overrides = {}) {
  const sceneFrames = [];
  const hudFrames = [];
  return {
    sceneFrames,
    hudFrames,
    sceneFactory: () => ({
      renderFrame: (index) => {
        sceneFrames.push(index);
        return Buffer.alloc(PLAN.bytesPerFrame, index + 1);
      },
      close: async () => {},
    }),
    hudFactory: () => ({
      renderFrame: (index) => {
        hudFrames.push(index);
        const b = Buffer.alloc(PLAN.bytesPerFrame);
        b[3] = 255; // 第一像素不透明，其余透明
        return b;
      },
      close: async () => {},
    }),
    ...overrides,
  };
}

test('成功路径：双流同帧号，逐帧叠加后进 sink，进度在写后发出', async () => {
  const { dir, outputPath } = setup();
  const events = [];
  const f = factories();
  try {
    const result = await runComposition({
      plan: PLAN,
      outputPath,
      sceneFactory: f.sceneFactory,
      hudFactory: f.hudFactory,
      encoderFactory: () => ({
        sink: { write: () => true },
        finish: async () => { writeFileSync(tempOutputPath(outputPath), 'NEW-VIDEO'); },
        abort: () => {},
      }),
      probe: () => ({ width: 4, height: 4, frames: 3, durationSec: 0.1 }),
      onFrame: (frame, total) => events.push([frame, total]),
    });
    assert.equal(result.ok, true);
    assert.deepEqual(f.sceneFrames, [0, 1, 2]);
    assert.deepEqual(f.hudFrames, [0, 1, 2]);
    assert.deepEqual(events, [[0, 3], [1, 3], [2, 3]]);
    assert.equal(readFileSync(outputPath, 'utf8'), 'NEW-VIDEO');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('取消：中途收到信号立即停止，旧成片不动，两端被关闭', async () => {
  const { dir, outputPath } = setup();
  const controller = new AbortController();
  let sceneClosed = false;
  let hudClosed = false;
  let encoderAborted = false;
  const f = factories();
  try {
    await assert.rejects(
      runComposition({
        plan: PLAN,
        outputPath,
        signal: controller.signal,
        sceneFactory: () => ({
          renderFrame: (i) => {
            if (i === 1) controller.abort();
            return Buffer.alloc(PLAN.bytesPerFrame);
          },
          close: async () => { sceneClosed = true; },
        }),
        hudFactory: () => ({
          renderFrame: () => Buffer.alloc(PLAN.bytesPerFrame),
          close: async () => { hudClosed = true; },
        }),
        encoderFactory: () => ({
          sink: { write: () => true },
          finish: async () => {},
          abort: () => { encoderAborted = true; },
        }),
        probe: () => ({}),
      }),
      (error) => error instanceof CompositionError && error.cancelled === true,
    );
    assert.equal(sceneClosed, true);
    assert.equal(hudClosed, true);
    assert.equal(encoderAborted, true);
    assert.equal(readFileSync(outputPath, 'utf8'), 'OLD-VIDEO');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('任一流尺寸不符立即失败，目标成片不受影响', async () => {
  const { dir, outputPath } = setup();
  const f = factories();
  try {
    await assert.rejects(
      runComposition({
        plan: PLAN,
        outputPath,
        sceneFactory: f.sceneFactory,
        hudFactory: () => ({
          renderFrame: () => Buffer.alloc(8),
          close: async () => {},
        }),
        encoderFactory: () => ({ sink: { write: () => true }, finish: async () => {}, abort: () => {} }),
        probe: () => ({}),
      }),
      /字节数|size/i,
    );
    assert.equal(readFileSync(outputPath, 'utf8'), 'OLD-VIDEO');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

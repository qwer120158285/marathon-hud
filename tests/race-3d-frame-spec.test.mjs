/**
 * Phase 0 / ADR-0026 帧流契约：帧规格与确定性假渲染器。
 *
 * 期望值来源：
 * - 每帧字节数 = width × height × 4（RGBA 8-bit），行跨度 = width × 4；
 * - 帧是唯一时钟（ADR-0026 决策 4）：frameTimeMs(index) = index / fps × 1000，
 *   与墙钟、渲染快慢无关；
 * - 相同 frameIndex 必须得到逐字节相同的输出（决策 5 的确定性契约，假渲染器据此构造）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createFrameSpec, FrameSpecError } from '../modules/race-3d/frame-spec.mjs';
import { createFakeRenderer } from '../modules/race-3d/adapters/fake-renderer.mjs';

const SPEC = createFrameSpec({ width: 64, height: 36, fps: 30, totalFrames: 10 });

test('帧规格推导字节数、行跨度与帧时刻，不依赖墙钟', () => {
  assert.equal(SPEC.bytesPerFrame, 64 * 36 * 4);
  assert.equal(SPEC.stride, 64 * 4);
  assert.equal(SPEC.frameTimeMs(0), 0);
  assert.equal(SPEC.frameTimeMs(30), 1000);
  assert.equal(SPEC.frameTimeMs(45), 1500);
});

test('像素格式固定 RGBA8，帧起点与总帧数随规格固定', () => {
  assert.equal(SPEC.pixelFormat, 'rgba');
  assert.equal(SPEC.frameIndexStart, 0);
  assert.equal(SPEC.totalFrames, 10);
});

test('非法规格（尺寸/帧率/帧数）在构造时拒绝', () => {
  assert.throws(() => createFrameSpec({ width: 0, height: 36, fps: 30, totalFrames: 1 }), FrameSpecError);
  assert.throws(() => createFrameSpec({ width: 64, height: -1, fps: 30, totalFrames: 1 }), FrameSpecError);
  assert.throws(() => createFrameSpec({ width: 64, height: 36, fps: 0, totalFrames: 1 }), FrameSpecError);
  assert.throws(() => createFrameSpec({ width: 64, height: 36, fps: 30, totalFrames: 0 }), FrameSpecError);
  assert.throws(() => createFrameSpec({ width: 64.5, height: 36, fps: 30, totalFrames: 1 }), FrameSpecError);
});

test('假渲染器产出定长帧，帧头编码 frameIndex 以便检测丢帧/重复帧/乱序', () => {
  const renderer = createFakeRenderer(SPEC);
  const a = renderer.renderFrame(0);
  const b = renderer.renderFrame(7);
  assert.equal(a.length, SPEC.bytesPerFrame);
  assert.equal(b.length, SPEC.bytesPerFrame);
  assert.equal(a.readUInt32LE(0), 0);
  assert.equal(b.readUInt32LE(0), 7);
  assert.notDeepEqual(a, b, '不同 frameIndex 必须产生不同字节');
});

test('假渲染器重复渲染同一帧逐字节相同（确定性）', () => {
  const renderer = createFakeRenderer(SPEC);
  const first = Buffer.from(renderer.renderFrame(5));
  const second = renderer.renderFrame(5);
  assert.deepEqual(second, first);
  assert.equal(renderer.stats().framesRendered, 2);
});

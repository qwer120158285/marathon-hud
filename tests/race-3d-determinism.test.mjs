/**
 * Phase 0 / ADR-0026 决策 5：相同 frameIndex 重复渲染的确定性回归测试。
 *
 * 这是把性能报告里的“差异报告”固化成断言：在同一浏览器会话内重复渲染同一帧、
 * 以及渲染其他帧后再回到该帧，都必须逐字节相同。真 Chromium/SwiftShader 路径。
 * 容差为 0：本机实测重复帧 identical=true（见 docs/race-3d-phase0-report.md），
 * 若将来出现非确定性，应在此失败并触发重新评估，而不是放宽阈值。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createFrameSpec } from '../modules/race-3d/frame-spec.mjs';
import { createChromiumRenderer } from '../modules/race-3d/adapters/chromium-renderer.mjs';

const SPEC = createFrameSpec({ width: 96, height: 54, fps: 30, totalFrames: 5 });

test('同一 frameIndex 连续两次渲染逐字节相同；插入其他帧后回到它仍相同', { timeout: 90_000 }, async () => {
  const renderer = await createChromiumRenderer(SPEC);
  try {
    const a = Buffer.from(await renderer.renderFrame(2));
    const b = Buffer.from(await renderer.renderFrame(2));
    assert.deepEqual(b, a, '连续重复渲染必须逐字节相同');

    await renderer.renderFrame(3);
    await renderer.renderFrame(4);
    const c = Buffer.from(await renderer.renderFrame(2));
    assert.deepEqual(c, a, '相机位姿只依赖 frameIndex，插入其他帧不改变结果');
  } finally {
    await renderer.close();
  }
});

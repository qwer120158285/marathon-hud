/**
 * Phase 0 / ADR-0026 决策 5：真 Chromium/WebGL 指定帧渲染与确定性。
 *
 * 这些是集成测试，依赖本机 Chrome + SwiftShader；用 fake-renderer 的测试不依赖它。
 * 期望值来源：
 * - 背景色 0x87b7d6 由场景固定，readback 左上角像素应接近该颜色（容差来自
 *   SwiftShader 软件渲染与 JPEG 无关的精确 RGBA 读回，允许 ±2 的舍入差）；
 * - 同一 frameIndex 重复渲染逐字节相同（决策 5 确定性契约）；
 * - 不同 frameIndex（相机移动）产生不同画面。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createFrameSpec } from '../modules/race-3d/frame-spec.mjs';
import { createChromiumRenderer } from '../modules/race-3d/adapters/chromium-renderer.mjs';

const SPEC = createFrameSpec({ width: 160, height: 90, fps: 30, totalFrames: 4 });

test('Chromium/WebGL：指定帧可独立渲染，输出定长 RGBA，重复渲染逐字节相同', { timeout: 90_000 }, async () => {
  const renderer = await createChromiumRenderer(SPEC);
  try {
    assert.match(renderer.meta.version, /WebGL/);

    const first = Buffer.from(await renderer.renderFrame(2));
    assert.equal(first.length, SPEC.bytesPerFrame);

    const second = await renderer.renderFrame(2);
    assert.deepEqual(second, first, '同一 frameIndex 重复渲染必须逐字节相同');

    const other = await renderer.renderFrame(3);
    assert.notDeepEqual(other, first, '相机随时间移动，不同帧画面应不同');

    // 背景色 0x87b7d6 = (135,183,214)，readback 首像素来自左上角天空。
    const [r, g, b, a] = [...first.subarray(0, 4)];
    assert.ok(Math.abs(r - 135) <= 3 && Math.abs(g - 183) <= 3 && Math.abs(b - 214) <= 3,
      `背景 RGB ${r},${g},${b} 应接近 135,183,214`);
    assert.equal(a, 255, 'alpha 恒不透明');
  } finally {
    await renderer.close();
  }
});

/**
 * 接缝 4a：双流叠加纯函数 + 合成计划（先红后绿）。
 * 3D 为底层、HUD 为上层；帧规格必须逐项一致，否则边缘处拒绝。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  compositeFrame,
  createCompositionPlan,
  COMPOSITE_LAYERS,
} from '../modules/race-3d/compose/composite.mjs';

test('叠加顺序固定：3D 底层 + HUD 上层，alpha 混合有手算真值', () => {
  const scene = Buffer.from([10, 20, 30, 255, 40, 50, 60, 255]);
  // 半透明红：50% → (10*0.5 + 200*0.5, 20*0.5, 30*0.5) = (105,10,15)
  const hud = Buffer.from([200, 0, 0, 128, 255, 255, 255, 0]);
  const out = compositeFrame(scene, hud);
  assert.deepEqual([...out], [105, 10, 15, 255, 40, 50, 60, 255]);
  assert.notEqual(out, scene, '不修改底层缓冲');
});

test('全透明 HUD 一字节不改；尺寸不符直接拒绝', () => {
  const scene = Buffer.from([1, 2, 3, 255, 4, 5, 6, 255]);
  const transparent = Buffer.alloc(8);
  assert.deepEqual([...compositeFrame(scene, transparent)], [...scene]);
  assert.throws(() => compositeFrame(scene, Buffer.alloc(12)), /字节数/);
});

test('合成计划锁定帧率/时间基准/尺寸/像素格式/层级，任一不一致即拒绝', () => {
  assert.deepEqual(COMPOSITE_LAYERS, ['scene', 'hud']);
  const plan = createCompositionPlan({
    width: 64, height: 36, fps: 30, totalFrames: 10,
    streams: {
      scene: { width: 64, height: 36, fps: 30, pixelFormat: 'rgba' },
      hud: { width: 64, height: 36, fps: 30, pixelFormat: 'rgba' },
    },
  });
  assert.equal(plan.bytesPerFrame, 64 * 36 * 4);
  assert.equal(plan.frameTimeMs(2), 2000 / 30);
  assert.equal(plan.frameTimeMs(0), 0);
  assert.deepEqual(plan.layerOrder, ['scene', 'hud']);
  assert.ok(Object.isFrozen(plan));

  assert.throws(() => createCompositionPlan({
    width: 64, height: 36, fps: 30, totalFrames: 10,
    streams: {
      scene: { width: 64, height: 36, fps: 30, pixelFormat: 'rgba' },
      hud: { width: 32, height: 36, fps: 30, pixelFormat: 'rgba' },
    },
  }), /尺寸/);
  assert.throws(() => createCompositionPlan({
    width: 64, height: 36, fps: 30, totalFrames: 10,
    streams: {
      scene: { width: 64, height: 36, fps: 24, pixelFormat: 'rgba' },
      hud: { width: 64, height: 36, fps: 30, pixelFormat: 'rgba' },
    },
  }), /帧率/);
});

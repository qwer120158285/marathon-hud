/**
 * 背压有界性测试（ADR-0026 决策 6 / Issue #65 验收 3）。
 *
 * 验收要求是「FFmpeg 降速消费时，3D 生产端出现有界背压，内存不随帧数线性增长」。
 * 这里用慢速 sink 模拟降速消费，验证两件事：
 *   1. 任一时刻「已渲染、尚未被 drain 确认」的在途帧恒为 1 —— 生产端不缓存整段帧；
 *   2. 帧数翻数倍时 RSS 不线性增长（诊断值，不作硬断言以免受 GC 抖动影响）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createFrameSpec } from '../modules/race-3d/frame-spec.mjs';
import { createFakeRenderer } from '../modules/race-3d/adapters/fake-renderer.mjs';
import { runFrameStream } from '../modules/race-3d/frame-stream.mjs';

const SPEC = createFrameSpec({ width: 64, height: 36, fps: 30, frameIndexStart: 0, totalFrames: 200 });
const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

test('慢速消费端：在途帧恒为 1，帧数翻倍不缓存、RSS 不线性增长', async (t) => {
  const metrics = [];
  for (const totalFrames of [50, 200]) {
    const spec = createFrameSpec({ ...SPEC, totalFrames });
    let inFlight = 0;
    let maxInFlight = 0;
    let written = 0;
    const sink = {
      write() {
        written += 1;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        return false; // 每帧都要求背压
      },
      async drain() {
        await delay(1); // 模拟 FFmpeg 降速消费
        inFlight -= 1;
      },
    };
    await runFrameStream({ spec, renderer: createFakeRenderer(spec), sink });
    t.diagnostic(`${totalFrames} 帧：写入 ${written}，峰值在途帧 ${maxInFlight}，RSS ${Math.round(process.memoryUsage().rss / 1048576)} MB`);
    assert.equal(written, totalFrames, '所有帧都要写出，不丢帧');
    assert.equal(inFlight, 0, '结束时在途帧归零');
    assert.equal(maxInFlight, 1, '任一时刻最多 1 帧在途，生产端不缓存');
    metrics.push(maxInFlight);
  }
  assert.deepEqual(metrics, [1, 1], '背压有界性与帧数无关');
});

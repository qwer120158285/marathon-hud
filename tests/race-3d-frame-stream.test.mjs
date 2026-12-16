/**
 * Phase 0 / ADR-0026 决策 6：帧流背压与规格校验。
 *
 * 期望值来源：
 * - sink.write 返回 false → 必须等 drain 后才写下一帧（有界背压）；
 * - 返回 Promise → 等它 resolve（管道断开用 reject 提前中止）；
 * - 每帧字节数必须等于规格，否则在交给 sink 前拒绝；
 * - 帧号从 frameIndexStart 连续递增，无丢帧/重复帧。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createFrameSpec } from '../modules/race-3d/frame-spec.mjs';
import { createFakeRenderer } from '../modules/race-3d/adapters/fake-renderer.mjs';
import { runFrameStream, FrameStreamSizeError } from '../modules/race-3d/frame-stream.mjs';

const SPEC = createFrameSpec({ width: 16, height: 8, fps: 30, totalFrames: 5, frameIndexStart: 0 });

test('帧流按帧号顺序推进，交给 sink 的每帧字节数正确，无丢帧/重复帧', async () => {
  const indices = [];
  const sink = {
    write(buffer) {
      indices.push(buffer.readUInt32LE(0));
      return true;
    },
  };
  const result = await runFrameStream({ spec: SPEC, renderer: createFakeRenderer(SPEC), sink });

  assert.deepEqual(indices, [0, 1, 2, 3, 4]);
  assert.equal(result.frames, 5);
  assert.equal(result.bytesWritten, SPEC.bytesPerFrame * 5);
});

test('frameIndexStart 非 0 时从起点连续推进', async () => {
  const spec = createFrameSpec({ width: 8, height: 4, fps: 30, totalFrames: 3, frameIndexStart: 100 });
  const indices = [];
  await runFrameStream({
    spec,
    renderer: createFakeRenderer(spec),
    sink: { write: (b) => { indices.push(b.readUInt32LE(0)); return true; } },
  });
  assert.deepEqual(indices, [100, 101, 102]);
});

test('write 返回 false 时等 drain 才继续，drain 前不写下一帧（背压）', async () => {
  const order = [];
  await runFrameStream({
    spec: SPEC,
    renderer: createFakeRenderer(SPEC),
    sink: {
      write(buffer) {
        // 除了第一帧，每个 write 之前都必须刚好发生过一次 drain。
        const writes = order.filter((x) => x.startsWith('write:')).length;
        const drains = order.filter((x) => x === 'drain').length;
        assert.equal(drains, writes, 'write 次数必须等于此前 drain 次数（首帧 write:0 时两者均为 0）');
        order.push(`write:${buffer.readUInt32LE(0)}`);
        return false; // 每帧都要求背压
      },
      async drain() {
        order.push('drain');
      },
    },
  });
  assert.equal(order[0], 'write:0');
  assert.equal(order[1], 'drain');
  // 5 帧：每帧一次 write + 一次 drain
  assert.equal(order.filter((x) => x.startsWith('write:')).length, 5);
  assert.equal(order.filter((x) => x === 'drain').length, 5);
});

test('write 返回 Promise 时等它 resolve 后才画下一帧', async () => {
  const order = [];
  let release = null;
  const gate = new Promise((r) => { release = r; });
  let first = true;
  const done = runFrameStream({
    spec: SPEC,
    renderer: createFakeRenderer(SPEC),
    sink: {
      write(buffer) {
        order.push(`write:${buffer.readUInt32LE(0)}`);
        if (first) {
          first = false;
          return gate;
        }
        return true;
      },
    },
  });
  // gate 未 resolve 前只写了第 0 帧。
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(order, ['write:0']);
  release();
  await done;
  assert.deepEqual(order, ['write:0', 'write:1', 'write:2', 'write:3', 'write:4']);
});

test('sink 拒绝（管道断开）时提前中止，不再写后续帧', async () => {
  const seen = [];
  await assert.rejects(
    runFrameStream({
      spec: SPEC,
      renderer: createFakeRenderer(SPEC),
      sink: {
        write(buffer) {
          seen.push(buffer.readUInt32LE(0));
          return Promise.reject(new Error('pipe broken'));
        },
      },
    }),
    /pipe broken/,
  );
  assert.deepEqual(seen, [0], '第一帧失败后立即停止');
});

test('渲染器返回错误尺寸的帧时拒绝，且不交给 sink', async () => {
  const badSpec = createFrameSpec({ width: 8, height: 8, fps: 30, totalFrames: 2 });
  let writes = 0;
  await assert.rejects(
    runFrameStream({
      spec: badSpec,
      renderer: { renderFrame: () => Buffer.alloc(7) },
      sink: { write: () => { writes += 1; return true; } },
    }),
    FrameStreamSizeError,
  );
  assert.equal(writes, 0);
});

test('onFrame 回调在每帧进入 sink 后上报', async () => {
  const reported = [];
  await runFrameStream({
    spec: SPEC,
    renderer: createFakeRenderer(SPEC),
    sink: { write: () => true },
    onFrame: (frame, total) => reported.push([frame, total]),
  });
  assert.equal(reported.length, 5);
  assert.deepEqual(reported[0], [0, 5]);
  assert.deepEqual(reported[4], [4, 5]);
});

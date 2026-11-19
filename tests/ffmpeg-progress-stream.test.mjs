/**
 * FFmpeg `-progress` 流式解析（spec #19 / ticket #24）。
 *
 * 期望值来源：真实 4.4.1 样本 tests/fixtures/ffmpeg-4.4.1-progress.txt
 * （out_time_us=966732 对应 out_time=00:00:00.966732 → 966.732 ms）。
 * 这里刻意把样本切成任意小块写入假进程 stdout：真实管道同样会在任意字节处切分，
 * 解析必须跨 chunk 缓冲半行，不能假设一次 data 就是完整进度块。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { startFfmpeg } from '../cli/ffmpeg.mjs';

const FIXTURE = fileURLToPath(new URL('./fixtures/ffmpeg-4.4.1-progress.txt', import.meta.url));
const realSample = readFileSync(FIXTURE, 'utf8');

/** 带 stdout 的假 FFmpeg：与真进程一样提供 stdin / stdout / stderr / on / once / kill。 */
function fakeFfmpeg() {
  const events = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new Writable({
    write(_chunk, _encoding, callback) { callback(); },
  });
  const child = {
    stdin,
    stdout,
    stderr,
    on: events.on.bind(events),
    once: events.once.bind(events),
    kill() {},
  };
  return {
    child,
    stdout,
    exit(code = 0) { events.emit('close', code, null); },
  };
}

function start(fake, onProgress) {
  return startFfmpeg({
    args: ['-progress', 'pipe:1', '-i', 'in.mp4', 'out.mp4'],
    spawnImpl: () => fake.child,
    onProgress,
  });
}

test('stdout 按任意小块到达时跨 chunk 缓冲半行，最终换算为毫秒', { timeout: 5000 }, async () => {
  const fake = fakeFfmpeg();
  const seen = [];
  const ffmpeg = start(fake, (progress) => seen.push(progress.processedTimeMs));

  for (let index = 0; index < realSample.length; index += 7) {
    fake.stdout.write(realSample.slice(index, index + 7));
  }
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(ffmpeg.progressTimeMs(), 966.732);
  assert.ok(seen.length > 0, 'onProgress 至少被调用一次');
  assert.equal(seen.at(-1), 966.732);
});

test('多个进度块取最新值；半行在下一块到达前不产生错误读数', { timeout: 5000 }, async () => {
  const fake = fakeFfmpeg();
  const ffmpeg = start(fake);

  fake.stdout.write('frame=1\nout_time_us=0\nprogress=continue\nout_time_us=25000');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ffmpeg.progressTimeMs(), 0, '半行里的数值不能提前生效');

  fake.stdout.write('0\nprogress=continue\n');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ffmpeg.progressTimeMs(), 250, 'out_time_us=250000 微秒 → 250 ms');
});

test('stdout 持续 drain：大量进度输出不会积压在管道里', { timeout: 5000 }, async () => {
  const fake = fakeFfmpeg();
  start(fake);

  const block = 'frame=30\nfps=0.00\nout_time_us=1000000\nout_time_ms=1000000\nprogress=continue\n';
  const payload = block.repeat(400);
  fake.stdout.write(payload);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(fake.stdout.readableLength, 0, 'stdout 必须被持续读走，不能留在缓冲区里阻塞 FFmpeg');
  assert.equal(fake.stdout.isPaused(), false);
});

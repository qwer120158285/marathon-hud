/**
 * FFmpeg 4.4.1 `-progress` 时间字段换算（issue #23，spec #19 B0 准入门槛）。
 *
 * 期望值来源：本机实测样本 tests/fixtures/ffmpeg-4.4.1-progress.txt。
 * 采集命令（真实运行，非手工编造）：
 *   ffmpeg -hide_banner -nostats -loglevel error -y \
 *     -f lavfi -i testsrc=size=108x192:rate=30 -t 1 \
 *     -c:v libx264 -pix_fmt yuv420p -preset ultrafast \
 *     -progress pipe:1 /tmp/cap.mp4 > tests/fixtures/ffmpeg-4.4.1-progress.txt
 * 本机版本：ffmpeg version 4.4.1-tessus（libx264 / libx265）。
 *
 * 实测结论：该构建里 out_time_ms 与 out_time_us 数值相同，均为微秒量级
 * （out_time_ms=966732 对应 out_time=00:00:00.966732，即 966.732 ms）。
 * 若把 out_time_ms 当毫秒，会得到 966732 ms，放大 1000 倍。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { parseProgressTimeMs } from '../cli/ffmpeg.mjs';

const FIXTURE = fileURLToPath(new URL('./fixtures/ffmpeg-4.4.1-progress.txt', import.meta.url));
const realSample = readFileSync(FIXTURE, 'utf8');

test('真实 4.4.1 样本：out_time_us / 1000 → 毫秒，与 out_time 人读字段一致', () => {
  const ms = parseProgressTimeMs(realSample);
  assert.ok(ms !== null, '样本里应能解析出处理时长');
  assert.ok(
    Math.abs(ms - 966.732) < 1e-6,
    `期望 966.732 ms（来自 out_time=00:00:00.966732），实际 ${ms}`,
  );
});

test('out_time_us 与 out_time_ms 并存且冲突时，以 out_time_us 为准', () => {
  // 基于真实样本，仅把 out_time_ms 改成一个刻意冲突的值，验证优先级不受字段名影响。
  const conflicting = realSample.replace('out_time_ms=966732', 'out_time_ms=123456789');
  const ms = parseProgressTimeMs(conflicting);
  assert.ok(
    Math.abs(ms - 966.732) < 1e-6,
    `应取 out_time_us=966732 → 966.732 ms，实际 ${ms}`,
  );
});

test('仅有 out_time_ms 时按微秒换算，绝不当成毫秒（杜绝 1000 倍偏差）', () => {
  // 4.4.1 真实输出证明该字段是微秒量级；缺失 out_time_us 时仍按微秒 / 1000 处理。
  const onlyMsField = 'progress=continue\nout_time_ms=966732\nout_time=00:00:00.966732\n';
  const ms = parseProgressTimeMs(onlyMsField);
  assert.ok(ms !== null);
  assert.ok(
    Math.abs(ms - 966.732) < 1e-6,
    `期望 966.732 ms，实际 ${ms}（当成毫秒会得 966732）`,
  );
  assert.notEqual(ms, 966732, '绝不能把 out_time_ms 原值当毫秒');
});

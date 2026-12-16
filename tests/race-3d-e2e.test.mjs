/**
 * Phase 0 端到端：3D 渲染器 → RGBA 帧流 → FFmpeg → 成片核对。
 *
 * 两个适配器都跑：
 * - fake：纯管线，快，验证无丢帧/重复帧/尺寸正确；
 * - chromium：真 WebGL readback，验证 readPixels 契约端到端可用。
 *
 * 期望值来自 ffprobe 实测（nb_frames / width / height / pix_fmt），不信任渲染器自报。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { renderPhase0 } from '../cli/race-3d-render.mjs';
import { probeVideo } from '../cli/ffprobe.mjs';

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'race3d-e2e-'));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('E2E（fake）：渲染 → 编码 → 成片帧数/尺寸/像素格式正确', { timeout: 30_000 }, async () => {
  await withTempDir(async (dir) => {
    const output = path.join(dir, 'clip.mp4');
    const result = await renderPhase0({
      width: 96, height: 54, fps: 30, frames: 12, adapter: 'fake', output,
    });
    assert.equal(result.ok, true);
    const probe = probeVideo(output, { countFrames: true });
    assert.equal(probe.width, 96);
    assert.equal(probe.height, 54);
    assert.equal(probe.pixFmt, 'yuv420p');
    assert.equal(probe.frames, 12);
  });
});

test('E2E（chromium）：真 WebGL readback → 编码 → 成片帧数/尺寸正确', { timeout: 90_000 }, async () => {
  await withTempDir(async (dir) => {
    const output = path.join(dir, 'clip.mp4');
    const result = await renderPhase0({
      width: 96, height: 54, fps: 30, frames: 6, adapter: 'chromium', output,
    });
    assert.equal(result.ok, true);
    assert.match(result.meta.version, /WebGL/);
    const probe = probeVideo(output, { countFrames: true });
    assert.equal(probe.width, 96);
    assert.equal(probe.height, 54);
    assert.equal(probe.frames, 6);
  });
});

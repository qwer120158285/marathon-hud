/**
 * Phase 3 浏览器集成：Scene Package + 镜头包 + 回放包三层路线。
 * 用构建好的真实样例包；断言指定帧确定性、跨帧有变化、零外部请求。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createFrameSpec } from '../modules/race-3d/frame-spec.mjs';
import { createChromiumRenderer } from '../modules/race-3d/adapters/chromium-renderer.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SPEC = createFrameSpec({ width: 96, height: 54, fps: 30, totalFrames: 4 });
const PACKAGE = path.join(REPO_ROOT, 'data', 'scene-packages', 'guangzhou-start');
const CAMERA = path.join(REPO_ROOT, 'data', 'camera-timelines', 'guangzhou-start', 'camera.json');
const REPLAY = path.join(REPO_ROOT, 'data', 'replay-packages', 'guangzhou-start', 'replay.json');

test('浏览器加载回放包：三层路线存在、指定帧确定、跨帧画面变化', { timeout: 120_000 }, async () => {
  const renderer = await createChromiumRenderer(SPEC, {
    scenePage: 'package-scene.html',
    packageDir: PACKAGE,
    timelinePath: CAMERA,
    replayPath: REPLAY,
    pageSetup: async (page) => {
      await page.setRequestInterception(true);
      page.on('request', (request) => {
        const url = new URL(request.url());
        if (url.protocol === 'http:' && url.hostname === '127.0.0.1') request.continue();
        else request.abort();
      });
    },
  });
  try {
    assert.equal(renderer.meta.routeLayers, 3);
    assert.ok(renderer.meta.replayId);
    const hashes = [];
    for (let i = 0; i < SPEC.totalFrames; i += 1) {
      hashes.push(createHash('sha256').update(await renderer.renderFrame(i)).digest('hex'));
    }
    const repeat = createHash('sha256').update(await renderer.renderFrame(0)).digest('hex');
    assert.equal(repeat, hashes[0], '同帧重复渲染逐字节一致');
    assert.equal(new Set(hashes).size, SPEC.totalFrames, '每帧画面不同（镜头 + 路线推进）');
    const stats = await renderer.sceneStats();
    assert.ok(stats.objects > 0);
    assert.ok(stats.triangles > 0);
  } finally {
    await renderer.close();
  }
});

/**
 * 抽帧预览的临时文件策略。
 *
 * 帧是串行处理的，所以 HUD 临时 PNG 必须**复用同一个文件名**、并在整轮结束时删一次：
 * 逐帧新建 / 删除会让删除次数随帧数线性增长（30 张预览 = 30 次 unlink），
 * 遇到按轮次累计删除量设阈值的环境会直接打断预览（实测第 21 帧退出码 3）。
 *
 * 这里用假 renderer + 假 FFmpeg 只观察文件系统行为，不编码任何像素。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { renderPreviewFrames } from '../cli/preview.mjs';

/** 只满足 encodePng 的 `toBuffer('image/png')` 契约。 */
const fakeRenderer = {
  renderFrame: () => ({
    canvas: { toBuffer: () => Buffer.from('fake-png') },
  }),
};

/** 假 FFmpeg：立刻成功，并把「当时目录里有哪些文件」记下来。 */
function fakeSpawn(observed) {
  return (command, args) => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    // argc: ... -i video -i hud -o png → 取 -i 后第二个路径即 HUD 临时文件
    const hudIndex = args.indexOf('-i') + 1;
    const hudPath = args[args.indexOf('-i', hudIndex) + 1];
    observed.push({
      hudPath,
      dir: path.dirname(hudPath),
      siblings: readdirSync(path.dirname(hudPath)).filter((name) => name.startsWith('.hud-')),
    });
    setImmediate(() => {
      // 真实 FFmpeg 会写出目标 PNG，这里补上，供后续断言产物列表。
      const outputIndex = args.lastIndexOf('-y') + 2;
      const output = args[args.length - 1] ?? args[outputIndex];
      if (typeof output === 'string' && output.endsWith('.png')) writeFileSync(output, 'png');
      child.emit('close', 0, null);
    });
    return child;
  };
}

function tempDirOf() {
  return mkdtempSync(path.join(tmpdir(), 'hud-preview-temp-'));
}

test('同一轮预览的所有帧复用同一个 HUD 临时文件', async () => {
  const dir = tempDirOf();
  const observed = [];

  try {
    await renderPreviewFrames({
      renderer: fakeRenderer,
      videoPath: '/fake/video.mp4',
      fps: 30,
      width: 1080,
      height: 1920,
      frames: [0, 10, 20, 30],
      dir,
      spawnImpl: fakeSpawn(observed),
    });

    assert.equal(observed.length, 4);
    const names = new Set(observed.map((entry) => path.basename(entry.hudPath)));
    assert.equal(names.size, 1, `应只有一个临时文件名，实际：${[...names].join('、')}`);
    // 每帧执行时，目录里最多只有它自己这一个临时文件——不累积。
    for (const entry of observed) {
      assert.deepEqual(entry.siblings, [path.basename(entry.hudPath)]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('预览结束后不留 HUD 临时文件，只留产物', async () => {
  const dir = tempDirOf();

  try {
    const entries = await renderPreviewFrames({
      renderer: fakeRenderer,
      videoPath: '/fake/video.mp4',
      fps: 30,
      width: 1080,
      height: 1920,
      frames: [0, 30],
      dir,
      spawnImpl: fakeSpawn([]),
    });

    assert.equal(entries.length, 2);
    const leftovers = readdirSync(dir).filter((name) => name.startsWith('.hud-'));
    assert.deepEqual(leftovers, [], 'HUD 临时文件必须在整轮结束时删干净');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('某一帧失败时清掉这一帧的半成品 PNG，并保留临时文件供排查到结束', async () => {
  const dir = tempDirOf();
  const failAt = 30;
  let calls = 0;

  const spawnImpl = (command, args) => {
    calls += 1;
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => {
      if (calls === 2) {
        child.stderr.emit('data', Buffer.from('boom'));
        child.emit('close', 1, null);
        return;
      }
      writeFileSync(args[args.length - 1], 'png');
      child.emit('close', 0, null);
    });
    return child;
  };

  try {
    await assert.rejects(
      () => renderPreviewFrames({
        renderer: fakeRenderer,
        videoPath: '/fake/video.mp4',
        fps: 30,
        width: 1080,
        height: 1920,
        frames: [0, failAt, 60],
        dir,
        spawnImpl,
      }),
      /预览第 30 帧/,
    );

    // 失败帧的半成品不留，已完成的帧保留，临时文件也清掉了。
    const names = readdirSync(dir);
    assert.ok(!names.includes('frame-000030.png'), '失败帧的半成品必须清掉');
    assert.ok(names.includes('frame-000000.png'), '已完成的帧必须保留');
    assert.deepEqual(names.filter((name) => name.startsWith('.hud-')), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

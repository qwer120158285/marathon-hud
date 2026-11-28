/**
 * 抽帧预览的帧号选择（纯函数，issue #42）。
 *
 * 期望值来自规格 #30 Q34 / 票 #42：首帧与尾帧必选，中间按视频时间均匀分布；
 * 总数不足时不重复。断言用具体帧号，不回头用被测公式反推。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { selectPreviewFrames } from '../cli/preview.mjs';
import { parseArgs } from '../cli/args.mjs';

test('默认 7 张、100 帧：首尾加 5 张按视频时间均匀分布', () => {
  assert.deepEqual(
    selectPreviewFrames({ totalFrames: 100, count: 7 }),
    [0, 16, 33, 50, 66, 83, 99],
  );
});

test('总帧数不足时返回全部帧且不重复', () => {
  assert.deepEqual(selectPreviewFrames({ totalFrames: 3, count: 7 }), [0, 1, 2]);
});

test('只抽 1 张时取首帧', () => {
  assert.deepEqual(selectPreviewFrames({ totalFrames: 100, count: 1 }), [0]);
});

test('抽 2 张时取首帧与尾帧', () => {
  assert.deepEqual(selectPreviewFrames({ totalFrames: 60, count: 2 }), [0, 59]);
});

test('张数不是正整数时报错（数量只作本次请求参数，不做静默修正）', () => {
  assert.throws(() => selectPreviewFrames({ totalFrames: 60, count: 0 }), /正整数/);
  assert.throws(() => selectPreviewFrames({ totalFrames: 60, count: 1.5 }), /正整数/);
  assert.throws(() => selectPreviewFrames({ totalFrames: 60, count: '7' }), /正整数/);
});

test('总帧数必须是正整数', () => {
  assert.throws(() => selectPreviewFrames({ totalFrames: 0, count: 7 }), /总帧数/);
});


test('解析预览参数：--preview / --preview-frames / --preview-dir', () => {
  assert.deepEqual(parseArgs(['--project', 'p.json', '--preview', '--preview-frames', '9', '--preview-dir', 'out/p']), {
    project: 'p.json',
    preview: true,
    previewFrames: 9,
    previewDir: 'out/p',
    dryRun: false,
    validateOnly: false,
    progress: false,
    supervised: false,
    help: false,
  });
});

test('--preview-frames 非正整数时报参数错误', () => {
  assert.throws(() => parseArgs(['--preview', '--preview-frames', '0']), /正整数/);
  assert.throws(() => parseArgs(['--preview', '--preview-frames', 'abc']), /正整数/);
});

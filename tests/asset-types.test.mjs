/**
 * 共享素材类型 helper 的单元测试：浏览器与服务端的后缀集合、分类与可选判定
 * 必须来自同一份数据，避免两边各自维护导致面板按钮与探测端点不一致。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ASSET_FILE_EXTENSIONS,
  TCX_ASSET_EXTENSIONS,
  VIDEO_ASSET_EXTENSIONS,
  assetExtension,
  classifyAsset,
  isSelectableAsset,
} from '../shared/asset-types.js';

test('后缀集合：视频、TCX 与并集保持一致', () => {
  assert.deepEqual([...VIDEO_ASSET_EXTENSIONS], ['.mp4', '.mov', '.mkv', '.webm']);
  assert.deepEqual([...TCX_ASSET_EXTENSIONS], ['.tcx']);
  assert.deepEqual([...ASSET_FILE_EXTENSIONS], ['.mp4', '.mov', '.mkv', '.webm', '.tcx']);
  for (const extension of VIDEO_ASSET_EXTENSIONS) assert.equal(classifyAsset(extension), 'video');
  for (const extension of TCX_ASSET_EXTENSIONS) assert.equal(classifyAsset(extension), 'tcx');
  assert.equal(classifyAsset('.txt'), null);
  assert.equal(isSelectableAsset('.mov'), true);
  assert.equal(isSelectableAsset('.tcx'), true);
  assert.equal(isSelectableAsset('.txt'), false);
});

test('assetExtension 取末段后缀并转小写，多后缀名与大小写都按同一口径', () => {
  assert.equal(assetExtension('run.MP4'), '.mp4');
  assert.equal(assetExtension('a.b.tcx'), '.tcx');
  assert.equal(assetExtension('no-extension'), '');
  assert.equal(classifyAsset(assetExtension('clip.WEBM')), 'video');
});

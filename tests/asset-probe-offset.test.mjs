/**
 * 建议偏移量（#41）的行为测试：进程内 HTTP 服务 + 真实 ffprobe / TCX 解析。
 *
 * 只断言外部可见的 HTTP 语义与磁盘上的配置：
 * - 探测结果携带容器创建时刻、TCX 首点时刻、时间差与来源；
 * - 只有「创建时刻可解析 + 首点存在 + |差值| ≤ 视频时长」才给出建议值；
 * - 建议值绝不自行落盘，重新探测不覆盖已确认的 alignmentOffsetMs。
 *
 * 期望值来源：真实样本 activity_662602587.tcx 的首点时刻是已知事实
 * （2026-11-15T11:44:02.000Z），创建时刻由测试显式写入容器，差值即两者之差。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readTcx } from '../data/tcx.mjs';
import { REPO_ROOT, startEditorServer } from '../editor/serve.mjs';
import { chrome, evaluate, waitFor, withEditorPage } from './helpers/editor-page.mjs';
import { makeVideo } from './helpers/video.mjs';

const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));
const VALID_PROJECT = readFileSync(path.join(FIXTURES, 'project.valid.json'), 'utf8');
const SAMPLE_TCX = path.join(REPO_ROOT, 'activity_662602587.tcx');

/** 真实样本的首点时刻（TCX 首个 Trackpoint），作为独立事实锚点。 */
const FIRST_SAMPLE_TIME = '2026-11-15T11:44:02.000Z';
const FIRST_SAMPLE_MS = Date.parse(FIRST_SAMPLE_TIME);

async function withServer(t, options, run) {
  const handle = await startEditorServer(options);
  t.after(() => handle.close());
  return run(handle);
}

const probeUrl = (server, asset, project = 'project.json') =>
  `${server.url}/api/asset/probe?path=${encodeURIComponent(asset)}&project=${encodeURIComponent(project)}`;

/** mp4 容器只保留整秒创建时刻，偏移量取整秒才能原样往返。 */
const creationTimeAt = (offsetMs) => new Date(FIRST_SAMPLE_MS + offsetMs).toISOString();
const offsetVideoKey = (offsetMs, seconds) => `probe-offset-${offsetMs}-${seconds}s`;

/** 授权根内的临时工程；TCX 复制进同一目录，路径全部落在授权根内。 */
function projectRoot(t, { alignmentOffsetMs = 0, tcxPath = './activity.tcx' } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'hud-offset-root-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  copyFileSync(SAMPLE_TCX, path.join(root, 'activity.tcx'));

  const project = JSON.parse(VALID_PROJECT);
  project.alignmentOffsetMs = alignmentOffsetMs;
  project.tcx = {
    path: tcxPath,
    distanceMeters: 18278,
    trackpoints: 4828,
    laps: 19,
  };

  const projectFile = path.join(root, 'project.json');
  writeFileSync(projectFile, JSON.stringify(project, null, 2));
  return { root, projectFile };
}

/** 在授权根内放一段带（或不带）容器创建时刻的视频。 */
function placeVideo(root, { offsetMs = null, seconds = 12 } = {}) {
  const key = offsetMs === null ? `probe-offset-none-${seconds}s` : offsetVideoKey(offsetMs, seconds);
  const source = makeVideo({
    key,
    width: 320,
    height: 240,
    seconds,
    ...(offsetMs === null ? {} : { creationTime: creationTimeAt(offsetMs) }),
  });
  const target = path.join(root, 'clips', 'run.mp4');
  mkdirSync(path.dirname(target), { recursive: true });
  copyFileSync(source, target);
  return target;
}

test('探测视频：创建时刻可解析且差值在视频时长内时给出建议偏移量，且不落盘', async (t) => {
  const { root, projectFile } = projectRoot(t);
  placeVideo(root, { offsetMs: 2000, seconds: 12 });
  const before = readFileSync(projectFile, 'utf8');

  await withServer(t, { root }, async (server) => {
    const response = await fetch(probeUrl(server, 'clips/run.mp4'));
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    // 既有 probed 契约不变：建议信息是独立字段。
    assert.deepEqual(Object.keys(body.probed).sort(),
      ['dar', 'durationSec', 'height', 'rotation', 'sar', 'width']);

    const suggestion = body.offsetSuggestion;
    assert.equal(suggestion.creationTime, creationTimeAt(2000));
    assert.equal(suggestion.firstSampleTime, FIRST_SAMPLE_TIME);
    assert.equal(suggestion.deltaMs, 2000);
    assert.equal(suggestion.trustworthy, true);
    assert.equal(suggestion.suggestedOffsetMs, 2000);
    assert.equal(suggestion.reason, null);
    assert.match(suggestion.source, /creation_time/);
    assert.match(suggestion.source, /startTimeUtc/);
    assert.equal(readTcx(SAMPLE_TCX).startTimeUtc, FIRST_SAMPLE_TIME);
  });

  assert.equal(readFileSync(projectFile, 'utf8'), before);
});

test('探测视频：视频早于运动记录时时间差为负（负数 = 视频开始早于记录）', async (t) => {
  const { root } = projectRoot(t);
  placeVideo(root, { offsetMs: -3000, seconds: 12 });

  await withServer(t, { root }, async (server) => {
    const body = await (await fetch(probeUrl(server, 'clips/run.mp4'))).json();
    assert.equal(body.offsetSuggestion.deltaMs, -3000);
    assert.equal(body.offsetSuggestion.trustworthy, true);
    assert.equal(body.offsetSuggestion.suggestedOffsetMs, -3000);
  });
});

test('探测视频：容器没有创建时刻时不给建议值，并说明不可信原因', async (t) => {
  const { root } = projectRoot(t);
  placeVideo(root, { offsetMs: null, seconds: 12 });

  await withServer(t, { root }, async (server) => {
    const response = await fetch(probeUrl(server, 'clips/run.mp4'));
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.offsetSuggestion.creationTime, null);
    assert.equal(body.offsetSuggestion.firstSampleTime, FIRST_SAMPLE_TIME);
    assert.equal(body.offsetSuggestion.deltaMs, null);
    assert.equal(body.offsetSuggestion.trustworthy, false);
    assert.equal(body.offsetSuggestion.suggestedOffsetMs, null);
    assert.match(body.offsetSuggestion.reason, /创建时刻/);
    // 不可信原因是具体原因，不是笼统的「不可信」。
    assert.match(body.offsetSuggestion.reason, /缺失|无法解析/);
  });
});

test('探测视频：时间差超过视频时长时不给建议值，并说明超出范围', async (t) => {
  const { root } = projectRoot(t);
  placeVideo(root, { offsetMs: 60000, seconds: 1 });

  await withServer(t, { root }, async (server) => {
    const body = await (await fetch(probeUrl(server, 'clips/run.mp4'))).json();
    assert.equal(body.offsetSuggestion.creationTime, creationTimeAt(60000));
    assert.equal(body.offsetSuggestion.deltaMs, 60000);
    assert.equal(body.offsetSuggestion.trustworthy, false);
    assert.equal(body.offsetSuggestion.suggestedOffsetMs, null);
    assert.match(body.offsetSuggestion.reason, /视频时长/);
  });
});

test('探测视频：工程没有可读取的 TCX 首点时不 422，只给原始时刻与不可信原因', async (t) => {
  const { root } = projectRoot(t, { tcxPath: './missing.tcx' });
  placeVideo(root, { offsetMs: 2000, seconds: 12 });

  await withServer(t, { root }, async (server) => {
    const response = await fetch(probeUrl(server, 'clips/run.mp4'));
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.offsetSuggestion.creationTime, creationTimeAt(2000));
    assert.equal(body.offsetSuggestion.firstSampleTime, null);
    assert.equal(body.offsetSuggestion.suggestedOffsetMs, null);
    assert.equal(body.offsetSuggestion.trustworthy, false);
    assert.match(body.offsetSuggestion.reason, /TCX|运动记录/);
  });
});

test('探测视频：重新探测只更新建议值，已确认的 alignmentOffsetMs 保持不变', async (t) => {
  const { root, projectFile } = projectRoot(t, { alignmentOffsetMs: 42 });
  placeVideo(root, { offsetMs: 2000, seconds: 12 });
  const confirmed = JSON.parse(readFileSync(projectFile, 'utf8')).alignmentOffsetMs;

  await withServer(t, { root }, async (server) => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const body = await (await fetch(probeUrl(server, 'clips/run.mp4'))).json();
      assert.equal(body.offsetSuggestion.suggestedOffsetMs, 2000);
      assert.equal(JSON.parse(readFileSync(projectFile, 'utf8')).alignmentOffsetMs, confirmed);
    }
  });
});

test('探测 TCX：返回值补充首点时刻供建议依据使用，probed 契约不变', async (t) => {
  const { root } = projectRoot(t);
  copyFileSync(SAMPLE_TCX, path.join(root, 'run.tcx'));

  await withServer(t, { root }, async (server) => {
    const body = await (await fetch(probeUrl(server, 'run.tcx'))).json();
    assert.equal(body.kind, 'tcx');
    assert.deepEqual(Object.keys(body.probed).sort(), ['distanceMeters', 'laps', 'trackpoints']);
    assert.equal(body.firstSampleTime, FIRST_SAMPLE_TIME);
    assert.match(body.firstSampleSource, /startTimeUtc/);
  });
});

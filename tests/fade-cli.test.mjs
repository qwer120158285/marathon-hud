/**
 * 淡入淡出（#40）在 CLI 边界上的表现：配置接线、报告一行、截断提示走 stderr。
 *
 * 期望值来源：
 * - Q36 / ADR-0006 修订 2：报告必须说明两端是否启用与有效时长，未启用时写「未启用」；
 * - 提示不阻断导出，与既有「记录值过期」等提示同一口径（`提示：` 前缀，stderr）；
 * - 截断规则本身只在 shared/fade.js 定义一次，这里断言的是它对外的文案。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { runCli } from './helpers/cli.mjs';
import { makeVideo, projectWithVideo } from './helpers/video.mjs';
import { resolvePreset } from '../shared/presets.js';

const PRESET = resolvePreset('douyin-portrait');
const TCX_BASE_MS = Date.parse('2026-11-15T11:44:02.000Z');

/** 可控时长的 TCX：`count` 个采样点、间隔 `stepMs`，速度恒定 4 m/s。 */
function writeTcx(dir, { count, stepMs }) {
  const points = Array.from({ length: count }, (_, index) => {
    const time = new Date(TCX_BASE_MS + index * stepMs).toISOString();
    const distance = (4 * index * stepMs) / 1000;
    return [
      '          <Trackpoint>',
      `            <Time>${time}</Time>`,
      '            <AltitudeMeters>20.0</AltitudeMeters>',
      `            <DistanceMeters>${distance.toFixed(1)}</DistanceMeters>`,
      '            <HeartRateBpm><Value>140</Value></HeartRateBpm>',
      '            <RunCadence>88</RunCadence>',
      '          </Trackpoint>',
    ].join('\n');
  }).join('\n');

  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2">',
    '  <Activities>',
    '    <Activity Sport="Running">',
    `      <Id>${new Date(TCX_BASE_MS).toISOString()}</Id>`,
    `      <Lap StartTime="${new Date(TCX_BASE_MS).toISOString()}">`,
    `        <TotalTimeSeconds>${((count - 1) * stepMs) / 1000}</TotalTimeSeconds>`,
    `        <DistanceMeters>${(4 * (count - 1) * stepMs) / 1000}</DistanceMeters>`,
    '        <Track>',
    points,
    '        </Track>',
    '      </Lap>',
    '    </Activity>',
    '  </Activities>',
    '</TrainingCenterDatabase>',
    '',
  ].join('\n');

  const file = path.join(dir, 'fade.tcx');
  writeFileSync(file, xml);
  return file;
}

const VIDEO = makeVideo({
  key: 'fade-cli-green',
  width: PRESET.width,
  height: PRESET.height,
  seconds: 2,
  fps: 30,
  color: '0x2E8B57',
});

test('两端启用：报告写明有效时长，没有截断就不提示', () => {
  // 仓库真实 TCX 的区间是整场活动（小时级），200 ms 远小于半区间。
  const projectPath = projectWithVideo(VIDEO, (project) => {
    project.fade = { in: { enabled: true, ms: 200 }, out: { enabled: true, ms: 200 } };
  });

  const { code, stdout, stderr } = runCli(['--project', projectPath, '--preset', 'douyin-portrait', '--dry-run']);
  assert.equal(code, 0, stderr);
  assert.match(stdout, /淡入淡出\s+淡入 200 ms，淡出 200 ms/, `报告缺少淡入淡出行：\n${stdout}`);
  assert.doesNotMatch(stderr, /截断/, `不该有截断提示：${stderr}`);
});

test('老工程没有 fade 字段：报告明确写「未启用」，行为不变', () => {
  const projectPath = projectWithVideo(VIDEO);

  const { code, stdout, stderr } = runCli(['--project', projectPath, '--preset', 'douyin-portrait', '--dry-run']);
  assert.equal(code, 0, stderr);
  assert.match(stdout, /淡入淡出\s+淡入 未启用，淡出 未启用（区间内 alpha 恒 1）/);
});

test('超过半区间：stderr 给出截断提示，报告写实际生效时长', () => {
  // 区间 0–1000 ms（11 个点、间隔 100 ms），淡入 800 ms → 截断为 500 ms。
  const tcxDir = mkdtempSync(path.join(tmpdir(), 'marathon-hud-fade-tcx-'));
  const tcxPath = writeTcx(tcxDir, { count: 11, stepMs: 100 });
  const projectPath = projectWithVideo(VIDEO, (project) => {
    project.tcx = { path: tcxPath };
    project.fade = { in: { enabled: true, ms: 800 }, out: { enabled: false } };
  });

  try {
    const { code, stdout, stderr } = runCli([
      '--project', projectPath, '--preset', 'douyin-portrait', '--dry-run',
    ]);
    assert.equal(code, 0, stderr);
    assert.match(
      stderr,
      /^提示：淡入时长 800 ms 超过 HUD 有效区间一半（500 ms），已截断为 500 ms$/m,
      `stderr 缺少截断提示：${stderr}`,
    );
    assert.match(stdout, /淡入 500 ms（配置 800 ms，超过区间一半已截断）/);
    assert.match(stdout, /淡出 未启用/);
  } finally {
    rmSync(tcxDir, { recursive: true, force: true });
  }
});

test('5 分钟区间配 100 s 淡入：配置合法、不截断、无提示（原先被 60000 上限拒绝）', () => {
  // 区间 0–300000 ms（4 个点、间隔 100 s）；半区间 150000 ms，100000 ms 未超，不应截断。
  const tcxDir = mkdtempSync(path.join(tmpdir(), 'marathon-hud-fade-long-'));
  const tcxPath = writeTcx(tcxDir, { count: 4, stepMs: 100000 });
  const projectPath = projectWithVideo(VIDEO, (project) => {
    project.tcx = { path: tcxPath };
    project.fade = { in: { enabled: true, ms: 100000 }, out: { enabled: false } };
  });

  try {
    const { code, stdout, stderr } = runCli([
      '--project', projectPath, '--preset', 'douyin-portrait', '--dry-run',
    ]);
    assert.equal(code, 0, `规格内配置不应被拒（退出码 ${code}）：${stderr}`);
    assert.doesNotMatch(stderr, /截断/, `未超半区间不该提示截断：${stderr}`);
    assert.match(stdout, /淡入 100000 ms/, `报告应写实际生效时长：${stdout}`);
  } finally {
    rmSync(tcxDir, { recursive: true, force: true });
  }
});

test('5 分钟区间配 200 s 淡入：合法但截断到 150 s，stderr 提示', () => {
  const tcxDir = mkdtempSync(path.join(tmpdir(), 'marathon-hud-fade-long-trunc-'));
  const tcxPath = writeTcx(tcxDir, { count: 4, stepMs: 100000 });
  const projectPath = projectWithVideo(VIDEO, (project) => {
    project.tcx = { path: tcxPath };
    project.fade = { in: { enabled: true, ms: 200000 }, out: { enabled: false } };
  });

  try {
    const { code, stdout, stderr } = runCli([
      '--project', projectPath, '--preset', 'douyin-portrait', '--dry-run',
    ]);
    assert.equal(code, 0, stderr);
    assert.match(
      stderr,
      /^提示：淡入时长 200000 ms 超过 HUD 有效区间一半（150000 ms），已截断为 150000 ms$/m,
      `stderr 缺少截断提示：${stderr}`,
    );
    assert.match(stdout, /淡入 150000 ms（配置 200000 ms，超过区间一半已截断）/);
  } finally {
    rmSync(tcxDir, { recursive: true, force: true });
  }
});

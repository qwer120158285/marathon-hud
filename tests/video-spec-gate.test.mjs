/**
 * 素材规格闸门：色深硬拒、帧率提示（ADR 0003 尺寸校验的延伸）。
 *
 * 期望值来源：
 * - 出片编码固定 `libx264 + yuv420p`（`cli/render.mjs`），即 8 bit；10 bit 源必降位深；
 * - 色深与帧率来自真实素材 DJI_…0063_D.MP4 的 ffprobe 实测形状（hevc / yuv420p10le / 30000/1001）；
 * - 判定走 `runExportValidation` 的注入式 `probe`：不依赖造 10 bit 视频，也不启动 FFmpeg。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { runExportValidation, StageError } from '../cli/validate-pipeline.mjs';
import { loadSchema } from '../cli/project.mjs';
import { VALID_PROJECT_PATH, REPO_ROOT } from './helpers/cli.mjs';
import path from 'node:path';

const SCHEMA = loadSchema();

/** 一份合规的探测结果（8 bit / 30 fps），各用例按需覆盖。 */
const PROBE_8BIT = {
  width: 1080,
  height: 1920,
  sar: '1:1',
  dar: '9:16',
  rotation: 0,
  durationSec: 1,
  codecName: 'h264',
  pixFmt: 'yuv420p',
  bitDepth: 8,
  frameRateText: '30/1',
  frameRate: 30,
};

function projectOf(overrides = {}) {
  const project = JSON.parse(readFileSync(VALID_PROJECT_PATH, 'utf8'));
  project.sourceVideo = { path: 'source.mp4', probed: { ...PROBE_8BIT } };
  return { ...project, ...overrides };
}

/**
 * 只需帧尺寸合法即可；HUD 帧尺寸另有专门用例覆盖。
 * 契约形状与适配层一致：`createFrameCanvas` 返回 `{ canvas }`。
 */
const fakeCreateFrameCanvas = ({ width, height }) => ({ canvas: { width, height } });

async function validate(project, probeResult) {
  return runExportValidation({
    project,
    schema: SCHEMA,
    projectDir: REPO_ROOT,
    probe: () => probeResult,
    createFrameCanvas: fakeCreateFrameCanvas,
  });
}

// 验收项：10 bit 源在导出前被拦住，错误文本点名色深、像素格式与处理办法。
test('10 bit 合成源在 ffprobe 环节被拒绝', async () => {
  const probe = { ...PROBE_8BIT, codecName: 'hevc', pixFmt: 'yuv420p10le', bitDepth: 10 };

  await assert.rejects(
    () => validate(projectOf(), probe),
    (error) => {
      assert.ok(error instanceof StageError);
      assert.equal(error.stageId, 'ffprobe');
      const text = error.messages.join('；');
      assert.match(text, /合成源色深 10 bit（hevc yuv420p10le）/);
      assert.match(text, /请先转成 8 bit 素材再出片/);
      return true;
    },
  );
});

// 8 bit 源照常通过：这条闸门不能误杀绝大多数素材。
test('8 bit 合成源通过校验，且没有帧率提示', async () => {
  const result = await validate(projectOf(), PROBE_8BIT);

  assert.equal(result.warnings.length, 0);
});

// 帧率不一致只提示、不阻断：它不影响能否出片，但影响逐帧核对。
test('29.97 合成源通过校验，并带一条帧率重采样提示', async () => {
  const probe = { ...PROBE_8BIT, frameRateText: '30000/1001', frameRate: 30000 / 1001 };

  const result = await validate(projectOf(), probe);

  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /帧率 29\.97/);
  assert.match(result.warnings[0], /帧率比均匀重采样/);
});

// 工程显式声明 60 fps 时，30 fps 素材同样要提示——判断依据是工程值，不是写死的 30。
test('工程声明 60 fps 时，30 fps 素材给出提示', async () => {
  const project = projectOf();
  project.output = { ...project.output, fps: 60 };

  const result = await validate(project, PROBE_8BIT);

  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /≠ 成片 60 fps/);
});

// 色深未知（老素材、探测不全）不得拒绝：未知不等于有问题。
test('色深未知时不拒绝', async () => {
  const probe = { ...PROBE_8BIT, codecName: null, pixFmt: null, bitDepth: null };

  const result = await validate(projectOf(), probe);

  assert.ok(result.video);
  assert.deepEqual(result.warnings, []);
});

// 顺序保证：色深错误与「时长换算成 0 帧」这类前置错误不混在一起报，
// 必须先拿到可用的探测结果。这里用 path 指向真实工程目录外的相对路径，避免误读。
test('sourceVideo.path 缺失时仍在 schema 环节失败，不进入 ffprobe', async () => {
  const project = projectOf();
  project.sourceVideo = undefined;

  await assert.rejects(
    () => validate(project, PROBE_8BIT),
    (error) => {
      assert.equal(error.stageId, 'schema');
      return true;
    },
  );
});

// 记录值过期提示与帧率提示共存：两条提示都要留下，不能互相覆盖。
test('帧率提示与记录值过期提示同时存在', async () => {
  const probe = { ...PROBE_8BIT, frameRateText: '30000/1001', frameRate: 30000 / 1001 };
  const project = projectOf();
  // 记录值写 1 s，实测 60 s：差远超 1 s 容差。
  project.sourceVideo.probed = { ...PROBE_8BIT, durationSec: 1 };

  const result = await validate(project, { ...probe, durationSec: 60 });

  assert.equal(result.warnings.length, 2);
  assert.match(result.warnings.join('\n'), /帧率 29\.97/);
  assert.match(result.warnings.join('\n'), /记录值已过期/);
});

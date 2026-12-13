/**
 * 抽帧预览的规格口径（#49 / ADR 0022）。
 *
 * 接缝：注入 probe 结果的 `runExportValidation`；断言外部可观察的结论
 * （哪些进错误、哪些进提示），不造真实视频、不启动 FFmpeg。
 * 几何在 preview / export 两种口径都拒绝；色深只在 export 拒绝，
 * preview 降级成含实际色深、像素格式与处理办法的提示。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { runExportValidation, StageError } from '../cli/validate-pipeline.mjs';
import { loadSchema } from '../cli/project.mjs';
import { VALID_PROJECT_PATH, REPO_ROOT } from './helpers/cli.mjs';

const SCHEMA = loadSchema();

/** 8 bit / 30 fps / 1080×1920 的探测结果，各用例按需覆盖。 */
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

const PROBE_10BIT = {
  ...PROBE_8BIT,
  codecName: 'hevc',
  pixFmt: 'yuv420p10le',
  bitsPerRawSample: 10,
  bitDepth: 10,
};

function projectOf() {
  const project = JSON.parse(readFileSync(VALID_PROJECT_PATH, 'utf8'));
  project.sourceVideo = { path: 'source.mp4', probed: { ...PROBE_8BIT } };
  return project;
}

const fakeCreateFrameCanvas = ({ width, height }) => ({ canvas: { width, height } });

async function validate(probeResult, mode) {
  return runExportValidation({
    project: projectOf(),
    schema: SCHEMA,
    projectDir: REPO_ROOT,
    probe: () => probeResult,
    createFrameCanvas: fakeCreateFrameCanvas,
    ...(mode === undefined ? {} : { mode }),
  });
}

// 核心验收：同一份探测结果在 preview 通过、在 export 被拒；提示要说清色深与处理办法。
test('10 bit 探测结果：preview 口径通过并给出色深提示，export 口径仍被拒绝', async () => {
  const result = await validate(PROBE_10BIT, 'preview');

  assert.ok(result.video);
  const text = result.warnings.join('\n');
  assert.match(text, /10 bit/);
  assert.match(text, /yuv420p10le/);
  assert.match(text, /出片前需准备 8 bit 副本/);

  await assert.rejects(
    () => validate(PROBE_10BIT, 'export'),
    (error) => {
      assert.ok(error instanceof StageError);
      assert.equal(error.stageId, 'ffprobe');
      const message = error.messages.join('；');
      assert.match(message, /合成源色深 10 bit（hevc yuv420p10le）/);
      assert.match(message, /成片编码为 8 bit yuv420p/);
      assert.match(message, /请先转成 8 bit 素材再出片/);
      return true;
    },
  );
});

// 默认口径保持为 export：未显式传 mode 的调用方行为不变。
test('未指定 mode 时沿用 export 口径，10 bit 仍被拒绝', async () => {
  await assert.rejects(
    () => validate(PROBE_10BIT),
    (error) => error instanceof StageError && error.stageId === 'ffprobe',
  );
});

// 几何不符在两种口径下都必须拒绝，不能用「预览不看规格」偷懒放行。
test('宽高不符在 preview 与 export 口径下都被拒绝', async () => {
  const probe = { ...PROBE_10BIT, width: 1920, height: 1080, dar: '16:9' };
  for (const mode of ['preview', 'export']) {
    await assert.rejects(
      () => validate(probe, mode),
      (error) => {
        assert.ok(error instanceof StageError, `${mode} 口径未拒绝几何不符`);
        assert.equal(error.stageId, 'ffprobe');
        assert.match(error.messages.join('；'), /期望 1080×1920/);
        // preview 口径只报几何；export 口径同时报色深属于既有语义。
        if (mode === 'preview') {
          assert.doesNotMatch(error.messages.join('；'), /色深/);
        }
        return true;
      },
    );
  }
});

// SAR / DAR 也不受口径影响。
test('SAR 与 DAR 不符在 preview 口径下同样被拒绝', async () => {
  const badSar = { ...PROBE_8BIT, sar: '4:3' };
  const badDar = { ...PROBE_8BIT, dar: '16:9' };
  for (const probe of [badSar, badDar]) {
    await assert.rejects(
      () => validate(probe, 'preview'),
      (error) => {
        assert.ok(error instanceof StageError);
        assert.equal(error.stageId, 'ffprobe');
        return true;
      },
    );
  }
});

// 帧率只提示的两个口径必须一致，不能因色深降级而多出一条或消失。
test('帧率不一致在 preview 与 export 口径下都只提示', async () => {
  const probe = { ...PROBE_8BIT, frameRateText: '30000/1001', frameRate: 30000 / 1001 };
  const preview = await validate(probe, 'preview');
  const exported = await validate(probe, 'export');

  assert.equal(preview.warnings.length, 1);
  assert.deepEqual(preview.warnings, exported.warnings);
  assert.match(preview.warnings[0], /帧率 29\.97/);
});

// 色深探测不出时两种口径都不能拒绝，也不该凭空给出色深提示。
test('色深未知时 preview 与 export 都通过且无色深提示', async () => {
  const probe = { ...PROBE_8BIT, codecName: null, pixFmt: null, bitsPerRawSample: null, bitDepth: null };
  for (const mode of ['preview', 'export']) {
    const result = await validate(probe, mode);
    assert.ok(result.video);
    assert.deepEqual(result.warnings, []);
  }
});

// 8 bit 素材的既有行为不变：两种口径都干净通过。
test('8 bit 素材在两种口径下都通过且无提示', async () => {
  for (const mode of ['preview', 'export']) {
    const result = await validate(PROBE_8BIT, mode);
    assert.equal(result.warnings.length, 0);
  }
});

// 色深提示与帧率提示共存，不能互相覆盖。
test('10 bit + 29.97 fps 的 preview 同时给出色深与帧率提示', async () => {
  const probe = { ...PROBE_10BIT, frameRateText: '30000/1001', frameRate: 30000 / 1001 };
  const result = await validate(probe, 'preview');

  assert.equal(result.warnings.length, 2);
  const text = result.warnings.join('\n');
  assert.match(text, /10 bit/);
  assert.match(text, /帧率 29\.97/);
});

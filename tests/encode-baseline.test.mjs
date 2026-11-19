/**
 * C1 编码基线实验（ticket #26）的可观测输出测试。
 *
 * 接缝：scripts/encode-baseline.mjs 的导出（矩阵 / 锁死规格 / 参数拼装 /
 * 指标解析 / 阈值判定 / 补测规则 / 报告文本）。全部是纯函数，不启动 ffmpeg，
 * 因此测试快且稳定；真正的编码由脚本的 CLI 入口承担。
 *
 * 期望值来源：spec #19 的 Implementation Decisions「编码配置与实验」与
 * Testing Decisions「编码实验」（阈值、统计口径、基准组、13 组矩阵均写死）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  LOCKED_SPECS,
  MATRIX,
  THRESHOLDS,
  VISUAL_CHECKLIST,
  CONTROL_GROUP_ID,
  buildEncodeArgs,
  buildReferenceArgs,
  buildMetricArgs,
  parseMetricSummary,
  evaluateQuality,
  selectComparablePairs,
  computeAdoptionGate,
  buildReportMarkdown,
} from '../scripts/encode-baseline.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const REFERENCE = '/tmp/ref.ffv1.mkv';
const OUTPUT = '/tmp/enc.mp4';

/** 造一行 row（测试替身，不来自真实编码）。 */
function row(id, codec, crf, preset, ssim, psnr, bytes, encodeMs, extra = {}) {
  return {
    id, codec, crf, preset, pixFmt: 'yuv420p',
    ssim, psnr, outputBytes: bytes, encodeMs,
    kind: id === CONTROL_GROUP_ID ? 'control' : 'matrix',
    ...extra,
  };
}

// ---- 矩阵完整性 ------------------------------------------------------------

test('13 组矩阵：H.264 6 组 + H.265 6 组 + 控制组 1 组', () => {
  assert.equal(MATRIX.length, 13);
  const h264 = MATRIX.filter((g) => g.codec === 'h264');
  const h265 = MATRIX.filter((g) => g.codec === 'h265');
  assert.equal(h264.length, 7, 'H.264 含 6 组实验 + 1 组控制');
  assert.equal(h265.length, 6);

  const combos = new Set(MATRIX.map((g) => `${g.codec}/${g.crf}/${g.preset}`));
  for (const crf of [20, 22, 23]) {
    for (const preset of ['medium', 'slow']) {
      assert.ok(combos.has(`h264/${crf}/${preset}`), `缺 h264/${crf}/${preset}`);
    }
  }
  for (const crf of [26, 28, 30]) {
    for (const preset of ['medium', 'slow']) {
      assert.ok(combos.has(`h265/${crf}/${preset}`), `缺 h265/${crf}/${preset}`);
    }
  }
  assert.equal(new Set(MATRIX.map((g) => g.id)).size, 13, '组 id 必须唯一');
  assert.ok(MATRIX.every((g) => g.pixFmt === 'yuv420p'), '所有组锁死 yuv420p');
});

test('控制组复现当前生产配置：H.264 / CRF 19 / medium / yuv420p', () => {
  const control = MATRIX.find((g) => g.kind === 'control');
  assert.ok(control, '矩阵必须含一个控制组');
  assert.equal(control.id, CONTROL_GROUP_ID);
  assert.equal(control.codec, 'h264');
  assert.equal(control.crf, 19);
  assert.equal(control.preset, 'medium');
  assert.equal(control.pixFmt, 'yuv420p');
  assert.equal(MATRIX.filter((g) => g.kind === 'control').length, 1);

  const args = buildEncodeArgs({ referencePath: REFERENCE, outputPath: OUTPUT, group: control, specs: LOCKED_SPECS });
  assert.equal(args[args.indexOf('-c:v') + 1], 'libx264');
  assert.equal(args[args.indexOf('-crf') + 1], '19');
  assert.equal(args[args.indexOf('-preset') + 1], 'medium');
  assert.equal(args[args.indexOf('-pix_fmt') + 1], 'yuv420p');
});

// ---- 锁死规格 --------------------------------------------------------------

test('锁死规格写死为 1080×1920 / 30fps / 60s / 1800 帧 / yuv420p', () => {
  assert.equal(LOCKED_SPECS.presetId, 'douyin-portrait');
  assert.equal(LOCKED_SPECS.width, 1080);
  assert.equal(LOCKED_SPECS.height, 1920);
  assert.equal(LOCKED_SPECS.fps, 30);
  assert.equal(LOCKED_SPECS.durationSec, 60);
  assert.equal(LOCKED_SPECS.totalFrames, 1800);
  assert.equal(LOCKED_SPECS.pixelFormat, 'yuv420p');
  assert.equal(LOCKED_SPECS.colorSpace, 'bt709');
  assert.equal(LOCKED_SPECS.colorRange, 'tv');
  assert.equal(LOCKED_SPECS.totalFrames, LOCKED_SPECS.durationSec * LOCKED_SPECS.fps);
});

test('13 组编码全部来自同一份参考：无 scale/crop/pad/fps/分辨率改写', () => {
  for (const group of MATRIX) {
    const args = buildEncodeArgs({ referencePath: REFERENCE, outputPath: OUTPUT, group, specs: LOCKED_SPECS });

    // 输入只有一个：那份 FFV1 参考；不允许第二路输入或 filter_complex 改写。
    assert.equal(args.filter((a) => a === '-i').length, 1, `${group.id} 必须只有一路输入`);
    assert.equal(args[args.indexOf('-i') + 1], REFERENCE);

    for (const forbidden of ['-vf', '-filter_complex', '-s', '-r']) {
      assert.ok(!args.includes(forbidden), `${group.id} 不得含 ${forbidden}`);
    }
    for (const argument of args) {
      assert.doesNotMatch(argument, /\b(scale|crop|pad|fps)\b/i, `${group.id} 含被禁止的滤镜 ${argument}`);
    }

    // 像素格式 / 色彩空间 / 时间基对所有组一致（组间唯一差别只有 codec/crf/preset）。
    assert.equal(args[args.indexOf('-pix_fmt') + 1], LOCKED_SPECS.pixelFormat);
    assert.equal(args[args.indexOf('-colorspace') + 1], LOCKED_SPECS.colorSpace);
    assert.equal(args[args.indexOf('-color_range') + 1], LOCKED_SPECS.colorRange);
  }
});

test('H.265 组用 libx265、H.264 组用 libx264，preset/crf 从配置读出', () => {
  for (const group of MATRIX) {
    const args = buildEncodeArgs({ referencePath: REFERENCE, outputPath: OUTPUT, group, specs: LOCKED_SPECS });
    const expectedLib = group.codec === 'h265' ? 'libx265' : 'libx264';
    assert.equal(args[args.indexOf('-c:v') + 1], expectedLib, group.id);
    assert.equal(args[args.indexOf('-preset') + 1], group.preset, group.id);
    assert.equal(args[args.indexOf('-crf') + 1], String(group.crf), group.id);
  }
});

test('参考生成参数用 FFV1 无损 + overlay 0:0 + 同帧率同画幅，无 crop/pad', () => {
  const args = buildReferenceArgs({ hudPath: 'pipe:0', background: 'testsrc2=s=1080x1920:r=30:d=60', outputPath: REFERENCE, specs: LOCKED_SPECS });
  assert.equal(args[args.indexOf('-c:v') + 1], 'ffv1');
  assert.equal(args[args.indexOf('-pix_fmt') + 1], 'yuv420p');
  const filter = args[args.indexOf('-filter_complex') + 1];
  assert.match(filter, /overlay=0:0/);
  assert.match(filter, /shortest=1/);
  for (const argument of args) {
    assert.doesNotMatch(argument, /\b(scale|crop|pad)\b/, `参考参数含被禁止的滤镜 ${argument}`);
  }
});

// ---- 阈值与指标解析 --------------------------------------------------------

test('四项阈值写死：基准组 / All 行平均 / SSIM≤0.01 / PSNR≤1.0dB', () => {
  assert.equal(THRESHOLDS.baselineGroupId, 'h264-crf19-medium');
  assert.match(THRESHOLDS.statistic, /All/);
  assert.match(THRESHOLDS.statistic, /算术平均|arithmetic mean/i);
  assert.equal(THRESHOLDS.ssimMaxDrop, 0.01);
  assert.equal(THRESHOLDS.psnrMaxDropDb, 1.0);
  assert.equal(THRESHOLDS.sizeDropPct, 30);
  assert.equal(THRESHOLDS.encodeTimeFactor, 2);
});

test('从 FFmpeg 4.4.1 真实 SSIM/PSNR 汇总行解析全视频平均值', () => {
  const ssimLine = '[Parsed_ssim_0 @ 0x7f9] SSIM Y:0.987248 (18.94) U:0.985379 (18.35) V:0.990184 (20.08) All:0.987426 (19.005216)';
  const psnrLine = '[Parsed_psnr_0 @ 0x7f7] PSNR y:39.895259 u:37.538306 v:37.309825 average:38.906360 min:38.07 max:40.13';
  assert.equal(parseMetricSummary(ssimLine, 'ssim'), 0.987426);
  assert.equal(parseMetricSummary(psnrLine, 'psnr'), 38.906360);
  assert.equal(parseMetricSummary('no summary line', 'ssim'), null);
  assert.equal(parseMetricSummary('no summary line', 'psnr'), null);
});

test('画质判定边界：恰好 0.01 / 1.0dB 通过，超出即失败', () => {
  const baseline = row(CONTROL_GROUP_ID, 'h264', 19, 'medium', 0.99, 42.0, 1000, 1000);
  const atLimit = evaluateQuality(row('a', 'h264', 20, 'medium', 0.98, 41.0, 900, 900), baseline);
  assert.equal(atLimit.pass, true);
  assert.ok(Math.abs(atLimit.ssimDrop - 0.01) < 1e-12);
  assert.ok(Math.abs(atLimit.psnrDropDb - 1.0) < 1e-12);

  const overSsim = evaluateQuality(row('b', 'h265', 28, 'medium', 0.9799, 41.0, 600, 900), baseline);
  assert.equal(overSsim.pass, false);
  const overPsnr = evaluateQuality(row('c', 'h265', 30, 'medium', 0.98, 40.99, 600, 900), baseline);
  assert.equal(overPsnr.pass, false);
  // 更高质量（分数更高）不应被判失败：下降为负数仍 <= 阈值。
  const better = evaluateQuality(row('d', 'h264', 20, 'slow', 0.995, 44.0, 800, 2000), baseline);
  assert.equal(better.pass, true);
});

// ---- 补测规则（无可比画质组合时不下 H.265 优势结论）------------------------

test('无可比画质组合：不得产出 H.265 优势结论，要求补测', () => {
  const baseline = row(CONTROL_GROUP_ID, 'h264', 19, 'medium', 0.99, 42.0, 1000, 1000);
  // H.265 画质明显偏低，与任何 H.264 都不在同一阈值带内。
  const rows = [
    baseline,
    row('h264-20', 'h264', 20, 'medium', 0.985, 41.0, 900, 1000),
    row('h265-30', 'h265', 30, 'medium', 0.90, 32.0, 300, 1500),
  ];
  const gate = computeAdoptionGate(rows);
  assert.equal(gate.comparable, false);
  assert.equal(gate.h265Advantage, null);
  assert.equal(gate.requiresSupplementary, true);
  assert.equal(selectComparablePairs(rows).length, 0);
  assert.match(gate.reason, /补测/);
});

test('有可比组合：按体积降≥30% / 耗时≤2× / 无画质回退判定', () => {
  const baseline = row(CONTROL_GROUP_ID, 'h264', 19, 'medium', 0.99, 42.0, 1000, 1000);
  const rows = [
    baseline,
    row('h264-23', 'h264', 23, 'slow', 0.982, 41.2, 700, 1800),
    row('h265-26', 'h265', 26, 'medium', 0.981, 41.1, 420, 3000),
  ];
  const pairs = selectComparablePairs(rows);
  assert.ok(pairs.length >= 1, '应找到至少一组画质可比的 H.264/H.265 组合');
  const gate = computeAdoptionGate(rows);
  assert.equal(gate.comparable, true);
  assert.equal(gate.h265Advantage, true); // 420/700 = 40% 体积降，3000/1800 < 2×
});

// ---- 报告内容 --------------------------------------------------------------

function sampleReportData(overrides = {}) {
  const baseline = row(CONTROL_GROUP_ID, 'h264', 19, 'medium', 0.99, 42.0, 1_000_000, 1000);
  return {
    specs: LOCKED_SPECS,
    thresholds: THRESHOLDS,
    rows: [baseline, row('h264-20', 'h264', 20, 'medium', 0.985, 41.4, 900_000, 1100)],
    supplementaryRows: [],
    baselineRow: baseline,
    gate: computeAdoptionGate([baseline]),
    visualCheckPerformed: false,
    generatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

test('报告含 13 组表头、阈值、H.265 门槛、风险、平台待验证与视觉清单', () => {
  const md = buildReportMarkdown(sampleReportData());
  assert.match(md, /编码基线实验报告/);
  assert.match(md, /控制组/);
  assert.match(md, /SSIM/);
  assert.match(md, /PSNR/);
  assert.match(md, /0\.01/);
  assert.match(md, /1\.0\s*dB/);
  assert.match(md, /≥\s*30%/);
  assert.match(md, /2\s*倍/);
  assert.match(md, /HEVC/);
  assert.match(md, /待实际上传验证|待验证/);
  for (const item of VISUAL_CHECKLIST) {
    assert.ok(md.includes(item), `视觉清单缺：${item}`);
  }
  assert.ok(VISUAL_CHECKLIST.length >= 4);
});

test('未执行视觉抽查时逐项标 TODO，不谎称已做', () => {
  const md = buildReportMarkdown(sampleReportData({ visualCheckPerformed: false }));
  assert.match(md, /TODO/);
  const todoCount = (md.match(/TODO/g) ?? []).length;
  assert.ok(todoCount >= 4, '4 个视觉检查项都要标 TODO');
});

test('逐项视觉抽查结果分别落笔，未做的项仍标 TODO', () => {
  const notes = {
    '小字号文字与数字': '已放大抽查，最小一行轻微软化但仍可读。',
    '路线细线': '已抽查，连续无断裂。',
  };
  const md = buildReportMarkdown(sampleReportData({ visualCheckNotes: notes }));
  assert.match(md, /- \[x\] 小字号文字与数字：已放大抽查/);
  assert.match(md, /- \[x\] 路线细线：已抽查/);
  assert.match(md, /- \[ \] 半透明面板边缘：TODO/);
  assert.match(md, /- \[ \] 快速运动时的 HUD 画面：TODO/);
  assert.match(md, /静帧人工比对，不等同于完整视频连续观看/);
});

test('补测数据单独标注且不改写首轮结果', () => {
  const supp = row('h265-24-supp', 'h265', 24, 'medium', 0.982, 41.3, 400_000, 3000, { kind: 'supplementary' });
  const md = buildReportMarkdown(sampleReportData({ supplementaryRows: [supp] }));
  assert.match(md, /补测/);
  assert.match(md, /h265-24-supp/);
  assert.match(md, /不改写|不覆盖/);
});

test('报告不宣布推荐默认值：默认配置保持不变', () => {
  const md = buildReportMarkdown(sampleReportData());
  assert.match(md, /不宣布任何参数组合为推荐默认值|不宣布.*推荐默认/);

  // 脚本不得改动默认编码配置：cli/ffmpeg.mjs 与 project.json 仍是 CRF19/medium/yuv420p。
  const ffmpegSrc = readFileSync(path.join(REPO_ROOT, 'cli/ffmpeg.mjs'), 'utf8');
  assert.match(ffmpegSrc, /crf\s*=\s*19/);
  assert.match(ffmpegSrc, /x264Preset\s*=\s*'medium'/);
  assert.match(ffmpegSrc, /pixFmt\s*=\s*'yuv420p'/);
  const project = JSON.parse(readFileSync(path.join(REPO_ROOT, 'project.json'), 'utf8'));
  assert.equal(project.output.codec, 'libx264');
  assert.equal(project.output.pixFmt, 'yuv420p');
});

test('指标参数用 settb 归一时间基并把 SSIM/PSNR 都对齐到参考', () => {
  const ssimArgs = buildMetricArgs({ candidatePath: OUTPUT, referencePath: REFERENCE, metric: 'ssim' });
  const psnrArgs = buildMetricArgs({ candidatePath: OUTPUT, referencePath: REFERENCE, metric: 'psnr' });
  assert.equal(ssimArgs[ssimArgs.indexOf('-i') + 1], OUTPUT);
  assert.equal(ssimArgs[ssimArgs.indexOf('-i', ssimArgs.indexOf('-i') + 1) + 1], REFERENCE);
  assert.match(ssimArgs[ssimArgs.indexOf('-filter_complex') + 1], /settb=AVTB/);
  assert.match(ssimArgs[ssimArgs.indexOf('-filter_complex') + 1], /ssim/);
  assert.match(psnrArgs[psnrArgs.indexOf('-filter_complex') + 1], /psnr/);
});

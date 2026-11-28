/**
 * FFmpeg 参数拼装（ADR 0003「工具不负责 scale / crop / pad」、SPEC-v1 第 5 节）。
 *
 * 期望值来源：`archive/marathon-hud-demo/src/render.js` 里已在真机验证过的参数形状
 * （双输入 + overlay 0:0 + `-map 0:a?` + H.264 / yuv420p / faststart），
 * 以及本机 `ffmpeg -h` 的选项名（rawvideo 解复用器的 `-pixel_format`）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildFfmpegArgs, outputFormatOf } from '../cli/ffmpeg.mjs';

const INPUT = '/tmp/src.mp4';
const OUTPUT = '/tmp/final.mp4';

function buildArgs(overrides = {}) {
  return buildFfmpegArgs({
    inputPath: INPUT,
    outputPath: OUTPUT,
    width: 1080,
    height: 1920,
    fps: 30,
    totalFrames: 60,
    ...overrides,
  });
}

/** 取某个选项后面紧跟的取值。 */
function valueOf(args, flag) {
  const index = args.indexOf(flag);
  assert.notEqual(index, -1, `参数里缺少 ${flag}`);
  return args[index + 1];
}

test('双输入：源视频 + pipe:0 的 rawvideo rgba，画幅与帧率来自画布预设', () => {
  const args = buildArgs();

  assert.equal(valueOf(args, '-i'), INPUT);

  // 第二个输入必须是管道：rawvideo + rgba + WxH + 帧率，四者都要显式给出，
  // 否则 FFmpeg 会按默认值猜画幅，导致 HUD 像素错位。
  const second = args.lastIndexOf('-i');
  const pipeInput = args.slice(0, second);
  assert.ok(pipeInput.includes('-f'));
  assert.ok(pipeInput.includes('rawvideo'));
  assert.equal(pipeInput[pipeInput.indexOf('-f') + 1], 'rawvideo');
  assert.equal(valueOf(args.slice(0, second), '-pixel_format'), 'rgba');
  assert.equal(valueOf(args.slice(0, second), '-video_size'), '1080x1920');
  assert.equal(valueOf(args.slice(0, second), '-framerate'), '30');
  assert.equal(args[second + 1], 'pipe:0');
});

test('合成用 overlay 固定在 0:0，成片画面构图不被移动', () => {
  const args = buildArgs();
  const filter = valueOf(args, '-filter_complex');

  assert.match(filter, /overlay=0:0/);
  assert.match(filter, /\[0:v\].*\[base\]/);
  assert.match(filter, /\[1:v\].*\[ov\]/);
  assert.match(filter, /\[base\]\[ov\]overlay/);
  // 管道输入结束时合成也跟着结束，不会无限等帧。
  assert.match(filter, /shortest=1/);
  assert.equal(valueOf(args, '-map').length > 0, true);
});

// 验收项：参数中不含 scale / crop / pad（工具绝不改变源视频构图）。
test('参数里不出现 scale / crop / pad', () => {
  const args = buildArgs();

  for (const argument of args) {
    assert.doesNotMatch(
      argument,
      /\b(scale|crop|pad)\b/,
      `参数 "${argument}" 里出现了被禁止的滤镜`,
    );
  }
});

test('保留音频轨、H.264 / yuv420p / faststart', () => {
  const args = buildArgs();

  const maps = args.reduce((all, argument, index) => (
    argument === '-map' ? [...all, args[index + 1]] : all
  ), []);
  assert.deepEqual(maps, ['[v]', '0:a?']);

  assert.equal(valueOf(args, '-c:v'), 'libx264');
  assert.equal(valueOf(args, '-pix_fmt'), 'yuv420p');
  assert.equal(valueOf(args, '-movflags'), '+faststart');
  // stderr 只留错误：报错片段要能直接读到故障原因，不被输入元数据淹没。
  assert.equal(valueOf(args, '-loglevel'), 'error');
  assert.equal(args.at(-1), OUTPUT);
});

// spec #19：进度走 `-progress`，写到 stdout 管道，stderr 仍只留错误日志。
test('进度输出走 -progress pipe:1，与 loglevel error 并存', () => {
  const args = buildArgs();

  assert.equal(valueOf(args, '-progress'), 'pipe:1');
  assert.equal(valueOf(args, '-loglevel'), 'error');
  assert.ok(args.includes('-nostats'), '进度改由 -progress 汇报，不重复打印统计行');
});

// 输出时长由帧数决定：n 帧 @ fps → n / fps 秒，与源视频时长解耦。
test('输出时长按总帧数换算，误差在 1 ms 内', () => {
  const args = buildArgs({ totalFrames: 45, fps: 30 });

  assert.equal(Number(valueOf(args, '-t')), 1.5);
});

test('帧率与编码参数可被工程配置覆盖', () => {
  const args = buildArgs({ fps: 25, codec: 'libx264', crf: 18, preset: 'fast' });

  assert.equal(valueOf(args.slice(0, args.lastIndexOf('-i')), '-framerate'), '25');
  assert.equal(valueOf(args, '-crf'), '18');
  assert.equal(valueOf(args, '-preset'), 'fast');
});

// spec #19 C2：默认档必须逐项复现当前生产配置（控制组），不因 C1 实验结论而改变。
test('默认编码参数复现生产控制组：libx264 / CRF 19 / medium / yuv420p', () => {
  const args = buildArgs();

  assert.equal(valueOf(args, '-c:v'), 'libx264');
  assert.equal(valueOf(args, '-crf'), '19');
  assert.equal(valueOf(args, '-preset'), 'medium');
  assert.equal(valueOf(args, '-pix_fmt'), 'yuv420p');
});

// spec #19 C2：只开放 crf / preset，不开放码率，也不引入 quality 间接层。
test('编码参数里不出现码率控制选项', () => {
  const args = buildArgs();

  for (const flag of ['-b:v', '-maxrate', '-bufsize', '-qscale:v', '-qp']) {
    assert.equal(args.includes(flag), false, `不应出现码率控制选项 ${flag}`);
  }
});

// spec #19 C2：工程配置字段名就是 preset。
test('工程配置的 preset 字段直接控制 -preset', () => {
  const args = buildArgs({ preset: 'slow' });

  assert.equal(valueOf(args, '-preset'), 'slow');
});

// spec #19 C2：preset 是编码器速度档，与具体编码器解耦；x265 合法值同样可用。
test('编码器与预设解耦：libx265 也可使用同一 preset 词表', () => {
  const args = buildArgs({ codec: 'libx265', preset: 'slower', crf: 28 });

  assert.equal(valueOf(args, '-c:v'), 'libx265');
  assert.equal(valueOf(args, '-crf'), '28');
  assert.equal(valueOf(args, '-preset'), 'slower');
});

test('总帧数非法时拒绝拼装参数', () => {
  assert.throws(() => buildArgs({ totalFrames: 0 }), /总帧数/);
  assert.throws(() => buildArgs({ fps: 0 }), /帧率/);
});

// 正式渲染写的是临时成片名字（`.<basename>.partial-<pid>`），FFmpeg 无法从这种名字
// 推断容器，必须显式给 `-f`；容器按目标成片的扩展名决定（ADR-0006 修订 2）。
test('临时成片名无法推断容器时显式给出 -f，容器取自目标成片扩展名', () => {
  assert.equal(outputFormatOf('/tmp/out/final.mp4'), 'mp4');
  assert.equal(outputFormatOf('/tmp/out/final.MOV'), 'mov');

  const args = buildArgs({ outputPath: '/tmp/out/.final.mp4.partial-123', outputFormat: 'mp4' });
  const index = args.lastIndexOf('-f');
  assert.ok(index > 0, '参数里缺少 -f');
  assert.equal(args[index + 1], 'mp4');
  assert.equal(args.at(-1), '/tmp/out/.final.mp4.partial-123');

  // 不传时不加输出侧的 -f：不走进临时成片路径的调用方保持原来的「按扩展名推断」。
  const without = buildArgs();
  assert.equal(without.some((value, i) => value === '-f' && without[i + 1] === 'mp4'), false);
});

test('扩展名不是已知容器格式时拒绝拼装', () => {
  assert.throws(() => outputFormatOf('/tmp/out/final.xyz'), /容器格式/);
  assert.throws(() => outputFormatOf('/tmp/out/final'), /容器格式/);
});

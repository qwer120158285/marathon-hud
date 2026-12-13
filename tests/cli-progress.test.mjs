/**
 * CLI 进度协议（ticket #33 / 规格 #30 §4.4）：`--progress` 时 stdout 只能是纯 NDJSON 事件流。
 *
 * 接缝：真实 CLI 子进程（`tests/helpers/cli.mjs`）。只断言 stdout 事件、退出码与 stderr 文本，
 * 不 import 内部模块断言私有状态；期望值来源是规格里的协议契约与报告原文（帧数 = round(时长 × fps)）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { runCli, VALID_PROJECT_PATH, brokenProject } from './helpers/cli.mjs';
import { makeVideo, projectWithVideo } from './helpers/video.mjs';

/** 1 s 1080×1920 @30fps ≈ 30 帧：够验证帧号连续性，又不必等长片。 */
function smallProject(mutate = () => {}) {
  return projectWithVideo(
    makeVideo({ key: 'progress-portrait', width: 1080, height: 1920, seconds: 1, fps: 30 }),
    mutate,
  );
}

/** stdout → 事件数组；任何一行不是合法 JSON 都直接失败（纯 NDJSON 的硬要求）。 */
function parseEvents(stdout) {
  return stdout
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        assert.fail(`stdout 出现非 NDJSON 的行：${JSON.stringify(line)}`);
      }
    });
}

// 不传 --progress：既有调用方式完全不变——stdout 只有最终文本报告，没有任何 JSON 行。
test('不传 --progress 时 stdout 仍是原来的文本报告，没有 JSON 行', () => {
  const { code, stdout } = runCli([
    '--project', smallProject(),
    '--preset', 'douyin-portrait',
    '--dry-run',
  ]);

  assert.equal(code, 0);
  assert.match(stdout, /^校验通过：/);
  assert.match(stdout, /帧循环完成：30 帧/);
  assert.doesNotMatch(stdout, /^\{/m, '不传 --progress 时不应出现 NDJSON 事件');
});

// 传 --progress：每行一个事件，阶段固定 preparing → rendering → finalizing，
// 帧号 0 起连续到 totalFrames-1，最后是独立保留的文本报告。
test('--progress 时 stdout 是纯 NDJSON：三阶段 + 连续帧号 + 独立报告', () => {
  const { code, stdout, stderr } = runCli([
    '--project', smallProject(),
    '--preset', 'douyin-portrait',
    '--dry-run',
    '--progress',
  ]);

  assert.equal(code, 0, stderr);
  const events = parseEvents(stdout);
  for (const event of events) assert.equal(event.version, 1, `事件缺少 version: 1：${JSON.stringify(event)}`);

  const stages = events.filter((event) => event.type === 'stage').map((event) => event.stage);
  assert.deepEqual(stages, ['preparing', 'rendering', 'finalizing'], '阶段事件必须进入阶段时各发一次');

  const progress = events.filter((event) => event.type === 'progress');
  assert.equal(progress.length, 30, '一帧一个 progress 事件');
  progress.forEach((event, index) => {
    assert.equal(event.frame, index, '帧号必须从 0 起连续、单调、不重复');
    assert.equal(event.totalFrames, 30);
  });

  const last = events.at(-1);
  assert.equal(last.type, 'report', '最后必须是独立的报告事件');
  assert.match(last.text, /帧循环完成：30 帧/);
  assert.match(last.text, /校验通过：/);
});

// 失败路径：stdout 不得出现半条 JSON 或多行报告；错误全文留在 stderr，退出码不变。
// 协议口径（见 --help）：失败时不发 report 事件，只发到失败点为止的合法事件。
test('--progress 时 project.json 不存在：退出码 2，stdout 为空，错误只在 stderr', () => {
  const { code, stdout, stderr } = runCli([
    '--project', '/nonexistent/project.json',
    '--progress',
    '--dry-run',
  ]);

  assert.equal(code, 2);
  assert.equal(stdout, '', '解析与加载阶段的失败不应在 stdout 留下任何事件');
  assert.match(stderr, /无法读取 project\.json：\/nonexistent\/project\.json/);
});

test('--progress 时绘制期失败：stdout 全部是合法 JSON，没有 report 事件，退出码 2', () => {
  const file = smallProject((project) => {
    // 一行格位（40 px）放不下数据卡：联合校验仍通过，失败点在静态层预绘（属于 preparing）。
    project.layout.components.find((item) => item.id === 'metrics').rowSpan = 1;
  });

  const { code, stdout, stderr } = runCli([
    '--project', file,
    '--preset', 'douyin-portrait',
    '--progress',
    '--dry-run',
  ]);

  assert.equal(code, 2);
  const events = parseEvents(stdout);
  assert.deepEqual(
    events.map((event) => event.type),
    ['stage'],
    '失败发生在 preparing 里：只有进入阶段的 stage 事件',
  );
  assert.equal(events[0].stage, 'preparing');
  assert.equal(events.some((event) => event.type === 'report'), false, '失败时不发 report 事件');
  assert.match(stderr, /错误：组件 metrics 的矩形高 40 px 容不下 3 行数据卡/);
});

test('--progress 时 FFmpeg 失败：退出码 3，stdout 只有合法 JSON，错误在 stderr', { timeout: 120000 }, () => {
  const file = smallProject((project) => {
    project.output.path = './missing-dir/final.mp4';
  });

  const { code, stdout, stderr } = runCli([
    '--project', file,
    '--preset', 'douyin-portrait',
    '--progress',
  ]);

  assert.equal(code, 3);
  const events = parseEvents(stdout);
  assert.equal(events[0].type, 'stage');
  assert.equal(events[0].stage, 'preparing');
  assert.equal(events.some((event) => event.type === 'report'), false);
  assert.match(stderr, /\[ffmpeg-start\]/);
  assert.match(stderr, /No such file or directory/);
});

// 没有渲染阶段的命令：只报 preparing + report，不发 rendering / progress（口径见 --help）。
test('--validate-only 传 --progress：只有 preparing 与 report，没有帧进度', () => {
  const { code, stdout, stderr } = runCli([
    '--project', VALID_PROJECT_PATH,
    '--validate-only',
    '--progress',
  ]);

  assert.equal(code, 0, stderr);
  const events = parseEvents(stdout);
  assert.deepEqual(events.map((event) => event.type), ['stage', 'report']);
  assert.equal(events[0].stage, 'preparing');
  assert.match(events[1].text, /校验通过：/);
  // ADR 0019：校验对象是工程唯一的画布预设。
  assert.match(events[1].text, /联合校验通过：douyin-portrait（4 个组件）/);
});

// 完整出片：finalizing 覆盖合成器退出与报告落定，报告文本与不传 --progress 时逐字一致。
test('--progress 完整出片：阶段齐全、帧号连续，report 里是成片报告原文', { timeout: 120000 }, () => {
  const { code, stdout, stderr } = runCli([
    '--project', smallProject((project) => { project.output.path = './final.mp4'; }),
    '--preset', 'douyin-portrait',
    '--progress',
  ]);

  assert.equal(code, 0, stderr);
  const events = parseEvents(stdout);
  assert.deepEqual(
    events.filter((event) => event.type === 'stage').map((event) => event.stage),
    ['preparing', 'rendering', 'finalizing'],
  );

  const progress = events.filter((event) => event.type === 'progress');
  assert.equal(progress.length, 30);
  progress.forEach((event, index) => assert.equal(event.frame, index));

  const last = events.at(-1);
  assert.equal(last.type, 'report');
  assert.match(last.text, /^校验通过：/);
  assert.match(last.text, /成片\s+\S+\.mp4/);
  assert.match(last.text, /帧数\s+30（= round\(1 × 30\)）/);
});



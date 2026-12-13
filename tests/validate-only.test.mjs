import test from 'node:test';
import assert from 'node:assert/strict';

import { runCli, VALID_PROJECT_PATH, brokenProject, readValidProject } from './helpers/cli.mjs';
import { loadSchema, validateProject } from '../cli/project.mjs';

// 验收项 1：合法 project.json 经 --validate-only 通过，报告覆盖工程的唯一画布预设，退出码 0。
test('合法 project.json 校验通过，报告只覆盖工程的唯一画布预设', () => {
  const { code, stdout } = runCli(['--project', VALID_PROJECT_PATH, '--validate-only']);

  assert.equal(code, 0);
  assert.match(stdout, /douyin-portrait/);
  assert.match(stdout, /1080 × 1920/);
  assert.match(stdout, /27 列 × 48 行/);
  assert.match(stdout, /列 2–24，行 4–41/);
  // ADR 0019：一个工程只有一个画布预设，报告里不应再出现第二个预设段。
  assert.doesNotMatch(stdout, /bilibili-landscape/);
});

// 验收项 2：version 不合法 → 退出码 2，错误文本点名 version。
test('version 非法时退出码 2 并指出 version 字段', () => {
  const file = brokenProject((project) => {
    project.version = 2;
  });

  const { code, stderr } = runCli(['--project', file, '--validate-only']);

  assert.equal(code, 2);
  assert.match(stderr, /version 必须为 1，实际为 2/);
});

// 验收项 2：gridVersion 与 version 相互独立（ADR 0005 工程约束 3），各自点名报错。
test('gridVersion 非法时退出码 2 并指出 gridVersion 字段', () => {
  const file = brokenProject((project) => {
    project.gridVersion = 2;
  });

  const { code, stderr } = runCli(['--project', file, '--validate-only']);

  assert.equal(code, 2);
  assert.match(stderr, /gridVersion 必须为 1，实际为 2/);
  assert.doesNotMatch(stderr, /version 必须为 1/);
});

// 验收项 2：SPEC-v1 第 3.1 节「components[] 中同一 id 只能出现一次」。
test('components[] 的 id 重复时退出码 2 并指出重复的两处', () => {
  const file = brokenProject((project) => {
    project.layout.components[2].id = 'route';
  });

  const { code, stderr } = runCli(['--project', file, '--validate-only']);

  assert.equal(code, 2);
  assert.match(stderr, /layout\.components\[2\]\.id 与 layout\.components\[1\]\.id 重复（"route"）/);
});

// 验收项 2：目标预设为空 → 退出码 2（Schema targetPresets.minItems = 1）。
test('targetPresets 为空时退出码 2 并指出 targetPresets', () => {
  const file = brokenProject((project) => {
    project.targetPresets = [];
  });

  const { code, stderr } = runCli(['--project', file, '--validate-only']);

  assert.equal(code, 2);
  assert.match(stderr, /targetPresets 至少需要 1 项，实际为 0 项/);
});

// 验收项 2：目标预设未知 → 退出码 2，错误文本列出可用预设。
test('preset 含未知预设时退出码 2 并列出可用预设', () => {
  const file = brokenProject((project) => {
    project.preset = 'youtube-square';
  });

  const { code, stderr } = runCli(['--project', file, '--validate-only']);

  assert.equal(code, 2);
  assert.match(
    stderr,
    /preset 未知画布预设 "youtube-square"，可用预设：douyin-portrait、bilibili-landscape/,
  );
});

// ADR 0019：多预设工程不再合法，报错要说清「一个工程一个画布预设」与替代做法。
test('声明多个画布预设时退出码 2 并指向 ADR 0019', () => {
  const file = brokenProject((project) => {
    delete project.preset;
    project.targetPresets = ['douyin-portrait', 'bilibili-landscape'];
  });

  const { code, stderr } = runCli(['--project', file, '--validate-only']);

  assert.equal(code, 2);
  assert.match(stderr, /工程声明了 2 个画布预设（douyin-portrait、bilibili-landscape）/);
  assert.match(stderr, /ADR 0019/);
});

// 验收项 2：缺必填字段 → 退出码 2，错误文本指出字段全路径。
test('组件缺必填字段时退出码 2 并指出字段路径', () => {
  const file = brokenProject((project) => {
    delete project.layout.components[1].visible;
  });

  const { code, stderr } = runCli(['--project', file, '--validate-only']);

  assert.equal(code, 2);
  assert.match(stderr, /layout\.components\[1\]\.visible 是必填字段/);
});

// 验收项 2：类型错误 → 退出码 2，错误文本给出实际值与期望类型（ticket 举的例子）。
test('字段类型错误时退出码 2 并给出实际值', () => {
  const file = brokenProject((project) => {
    project.layout.components[2].colSpan = '8';
  });

  const { code, stderr } = runCli(['--project', file, '--validate-only']);

  assert.equal(code, 2);
  assert.match(stderr, /layout\.components\[2\]\.colSpan 必须是整数，实际为 "8"/);
});

// 验收项 2（类型错误的另一形态）：枚举值不在允许集合内。
test('枚举字段取值非法时退出码 2 并列出允许值', () => {
  const file = brokenProject((project) => {
    project.layout.components[0].anchor = 'top-center';
  });

  const { code, stderr } = runCli(['--project', file, '--validate-only']);

  assert.equal(code, 2);
  assert.match(
    stderr,
    /layout\.components\[0\]\.anchor 必须是 top-left \/ top-right \/ bottom-left \/ bottom-right 之一，实际为 "top-center"/,
  );
});

// Schema targetPresets.uniqueItems：同一预设重复出现属于配置错误。
test('targetPresets 重复时退出码 2', () => {
  const file = brokenProject((project) => {
    project.targetPresets = ['douyin-portrait', 'douyin-portrait'];
  });

  const { code, stderr } = runCli(['--project', file, '--validate-only']);

  assert.equal(code, 2);
  assert.match(stderr, /targetPresets 不能包含重复项，重复值："douyin-portrait"/);
});

// ADR 0019：画布预设只在根级 preset 声明。layout.sourcePresetId 这个旧字段必须被拒绝，
// 否则它又会变成第二个能被当成「当前画幅」的来源。
test('遗留字段 layout.sourcePresetId 被 Schema 拒绝，退出码 2', () => {
  const file = brokenProject((project) => {
    project.layout.sourcePresetId = 'douyin-portrait';
  });

  const { code, stderr } = runCli(['--project', file, '--validate-only']);

  assert.equal(code, 2);
  assert.match(stderr, /layout/);
  assert.match(stderr, /sourcePresetId/);
});

// Schema 的 additionalProperties: false 是契约的一部分：拼错字段名必须被拒绝，而不是静默忽略。
test('未知字段时退出码 2 并指出字段名', () => {
  const file = brokenProject((project) => {
    project.layout.components[0].marginPx = 12;
  });

  const { code, stderr } = runCli(['--project', file, '--validate-only']);

  assert.equal(code, 2);
  assert.match(stderr, /layout\.components\[0\]\.marginPx 是未知字段/);
});

// spec #19 C2：crf / preset 是可选编码配置；x264 与 x265 的合法 preset 都走同一份词表。
test('output.crf 与 output.preset 合法时通过校验（H.264 / H.265 预设）', () => {
  const h264 = readValidProject();
  h264.output.crf = 23;
  h264.output.preset = 'slow';
  assert.deepEqual(validateProject(h264, loadSchema()), []);

  const h265 = readValidProject();
  h265.output.codec = 'libx265';
  h265.output.crf = 28;
  h265.output.preset = 'slower';
  assert.deepEqual(validateProject(h265, loadSchema()), []);
});

// spec #19 C2：crf 必须是编码器合法范围内的整数（H.264 / H.265 均为 0–51）。
test('output.crf 非整数或超范围时退出码 2', () => {
  const fractional = brokenProject((project) => {
    project.output.crf = 19.5;
  });
  const fractionalResult = runCli(['--project', fractional, '--validate-only']);
  assert.equal(fractionalResult.code, 2);
  assert.match(fractionalResult.stderr, /output\.crf 必须是整数，实际为 19\.5/);

  const tooHigh = brokenProject((project) => {
    project.output.crf = 52;
  });
  const tooHighResult = runCli(['--project', tooHigh, '--validate-only']);
  assert.equal(tooHighResult.code, 2);
  assert.match(tooHighResult.stderr, /output\.crf 不能大于 51，实际为 52/);

  const negative = brokenProject((project) => {
    project.output.crf = -1;
  });
  const negativeResult = runCli(['--project', negative, '--validate-only']);
  assert.equal(negativeResult.code, 2);
  assert.match(negativeResult.stderr, /output\.crf 不能小于 0，实际为 -1/);
});

// spec #19 C2：preset 只接受 FFmpeg 的合法速度档，拼错必须报错而不是透传给 FFmpeg。
test('output.preset 非法时退出码 2 并列出可用档位', () => {
  const file = brokenProject((project) => {
    project.output.preset = 'insane';
  });

  const { code, stderr } = runCli(['--project', file, '--validate-only']);

  assert.equal(code, 2);
  assert.match(stderr, /output\.preset 必须是 .*medium.* 之一，实际为 "insane"/);
});

// spec #19 C2：暂不开放码率，也不引入 quality 间接层，二者都不是合法字段。
test('output 不接受 bitrate / quality 间接字段', () => {
  const file = brokenProject((project) => {
    project.output.bitrate = '8M';
    project.output.quality = 'high';
  });

  const { code, stderr } = runCli(['--project', file, '--validate-only']);

  assert.equal(code, 2);
  assert.match(stderr, /output\.bitrate 是未知字段/);
  assert.match(stderr, /output\.quality 是未知字段/);
});

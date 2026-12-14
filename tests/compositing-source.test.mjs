/**
 * 合成源：派生物新鲜就用它，否则用源视频（ADR 0022 / 票 #50）。
 *
 * 接缝：校验流水线注入 probe 结果，不造视频、不启动 FFmpeg；
 * 另有一条进程级用例手工放置 8 bit 副本后直接出片，不经过转码 CLI。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  mkdtempSync, writeFileSync, rmSync, readFileSync, statSync,
  copyFileSync, mkdirSync, existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  DERIVED_DIR,
  derivedFileName,
  derivedPath,
  PREPARE_ENCODE_ARGS,
  formatPrepareCommand,
} from '../cli/prepare-plan.mjs';
import { probeVideo } from '../cli/ffprobe.mjs';
import { runExportValidation, StageError } from '../cli/validate-pipeline.mjs';
import { loadSchema, saveProject, loadProject, validateProject } from '../cli/project.mjs';
import { CLI_PATH, REPO_ROOT, VALID_PROJECT_PATH } from './helpers/cli.mjs';
import { makeVideo, projectWithVideo } from './helpers/video.mjs';

const SCHEMA = loadSchema();

/** 异步跑 CLI；spawnSync 会卡住事件循环，node:test 超时杀不掉进程。 */
function runCliAsync(args, { timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], { cwd: REPO_ROOT });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI 超过 ${timeoutMs} ms 未结束\n${stderr.slice(-2000)}`));
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** 8 bit / 30 fps 的合规探测结果，各用例按需覆盖。 */
const PROBE_8BIT = {
  width: 1080,
  height: 1920,
  sar: '1:1',
  dar: '9:16',
  rotation: 0,
  durationSec: 80,
  codecName: 'h264',
  pixFmt: 'yuv420p',
  bitDepth: 8,
  frameRateText: '30/1',
  frameRate: 30,
};

const fakeCreateFrameCanvas = ({ width, height }) => ({ canvas: { width, height } });

function projectOf(prepared) {
  const project = JSON.parse(readFileSync(VALID_PROJECT_PATH, 'utf8'));
  project.sourceVideo = { path: 'source.mp4', probed: { ...PROBE_8BIT } };
  if (prepared !== undefined) project.sourceVideo.prepared = prepared;
  return project;
}

/**
 * 注入式校验：probe 按路径区分源视频与派生物；文件存在性用真实临时文件。
 * 返回 `{ run, paths }`，`paths.source` / `paths.derived` 是绝对路径。
 */
function validationHarness({ prepared, probeByPath, dir, mutate }) {
  const project = projectOf(prepared);
  mutate?.(project);
  const paths = {
    source: path.join(dir, 'source.mp4'),
    derived: prepared === undefined ? null : path.join(dir, prepared.path),
  };
  const probe = (filePath) => {
    const kind = filePath === paths.derived ? 'derived' : 'source';
    const result = probeByPath[kind];
    if (result instanceof Error) throw result;
    return result;
  };
  return {
    paths,
    run: (mode = 'export') => runExportValidation({
      project,
      schema: SCHEMA,
      projectDir: dir,
      mode,
      probe,
      createFrameCanvas: fakeCreateFrameCanvas,
    }),
  };
}

/** 建一个临时目录，并在里面放好源视频占位文件（存在性检查用）。 */
function tempDirWithSource() {
  const dir = mkdtempSync(path.join(tmpdir(), 'marathon-hud-composite-'));
  writeFileSync(path.join(dir, 'source.mp4'), 'fake source');
  return dir;
}

// ---- 纯计划函数（ticket #51 复用同一份参数）----

test('派生物文件名带 .8bit 标记，目录固定为 out/derived', () => {
  assert.equal(DERIVED_DIR, 'out/derived');
  assert.equal(derivedFileName('/some/run.MP4'), 'run.8bit.MP4');
  assert.equal(derivedPath('/some/run.mp4'), 'out/derived/run.8bit.mp4');
});

test('固定编码参数与可照抄命令包含像素格式与音频保留', () => {
  assert.deepEqual([...PREPARE_ENCODE_ARGS], [
    '-c:v', 'libx264', '-crf', '14', '-preset', 'medium',
    '-pix_fmt', 'yuv420p', '-c:a', 'copy', '-map', '0:v:0', '-map', '0:a?',
  ]);

  // 命令要能独立粘贴执行：先建目录，再 `-y` 免去覆盖确认。
  const command = formatPrepareCommand('/src/run.mp4', 'out/derived/run.8bit.mp4');
  assert.match(command, /^mkdir -p "out\/derived" && ffmpeg -y /);
  assert.match(command, /-pix_fmt yuv420p/);
  assert.match(command, /-c:a copy/);
  assert.match(command, /-map 0:v:0/);
  assert.match(command, /-map 0:a\?/);
  assert.doesNotMatch(command, /-map 0(?![:\?])/, '不能映射全部流');
  assert.match(command, /"\/src\/run\.mp4"/);
  assert.match(command, /"out\/derived\/run\.8bit\.mp4"/);
});

// ---- Schema：新增可选 prepared，旧工程不受影响 ----

test('prepared 可记录六项事实，旧工程没有该字段照常读写', () => {
  const without = projectOf();
  assert.deepEqual(validateProject(without, SCHEMA), []);

  const withPrepared = projectOf({
    path: 'out/derived/source.8bit.mp4',
    sourceDurationSec: 80,
    durationSec: 80,
    bitDepth: 8,
    createdAt: '2026-12-13T00:00:00.000Z',
    params: '-c:v libx264 -crf 14 -preset medium -pix_fmt yuv420p -c:a copy -map 0',
  });
  assert.deepEqual(validateProject(withPrepared, SCHEMA), []);

  const dir = mkdtempSync(path.join(tmpdir(), 'marathon-hud-schema-'));
  try {
    const file = path.join(dir, 'project.json');
    writeFileSync(file, JSON.stringify(withPrepared));
    const { project: loaded } = loadProject(file);
    assert.equal(loaded.sourceVideo.prepared.bitDepth, 8);
    saveProject(file, loaded);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).sourceVideo.prepared.durationSec, 80);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 合成源选择：新鲜 / 无记录 / 过期 / 缺失 / 指向 10 bit ----

function preparedRecord(overrides = {}) {
  return {
    path: 'derived.mp4',
    sourceDurationSec: 80,
    durationSec: 80,
    bitDepth: 8,
    createdAt: '2026-12-13T00:00:00.000Z',
    params: '-c:v libx264 -crf 14 -preset medium -pix_fmt yuv420p -c:a copy -map 0',
    ...overrides,
  };
}

test('prepared 新鲜时探测派生物：出片通过，报告标记来源', async () => {
  const dir = tempDirWithSource();
  try {
    writeFileSync(path.join(dir, 'derived.mp4'), 'fake derived');
    const h = validationHarness({
      prepared: preparedRecord(),
      probeByPath: {
        source: PROBE_8BIT,
        derived: { ...PROBE_8BIT, codecName: 'derived-codec' },
      },
      dir,
    });

    const result = await h.run('export');

    assert.equal(result.videoPath, h.paths.derived);
    assert.equal(result.videoSource, 'prepared');
    assert.equal(result.video.codecName, 'derived-codec');
    assert.deepEqual(result.warnings, []);

    // 抽帧预览与出片共用同一份合成源（ticket #50）。
    const preview = await h.run('preview');
    assert.equal(preview.videoPath, result.videoPath);
    assert.equal(preview.videoSource, 'prepared');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('没有 prepared 记录时探测源视频', async () => {
  const dir = tempDirWithSource();
  try {
    const h = validationHarness({
      probeByPath: { source: PROBE_8BIT },
      dir,
    });

    const result = await h.run('export');

    assert.equal(result.videoPath, h.paths.source);
    assert.equal(result.videoSource, 'source');
    assert.deepEqual(result.warnings, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('派生物过期（源视频时长变化超过 1 s）时回落源视频并提示，不阻断', async () => {
  const dir = tempDirWithSource();
  try {
    writeFileSync(path.join(dir, 'derived.mp4'), 'fake derived');
    const h = validationHarness({
      prepared: preparedRecord({ sourceDurationSec: 80 }),
      probeByPath: {
        source: { ...PROBE_8BIT, durationSec: 90, codecName: 'source-codec' },
        derived: { ...PROBE_8BIT, codecName: 'derived-codec' },
      },
      dir,
      // probed 值与实测一致，避免「记录值过期」提示混入，隔离派生物过期这一条。
      mutate: (project) => { project.sourceVideo.probed.durationSec = 90; },
    });

    const result = await h.run('export');

    assert.equal(result.videoPath, h.paths.source);
    assert.equal(result.videoSource, 'source');
    assert.equal(result.video.codecName, 'source-codec');
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /合成源/);
    assert.match(result.warnings[0], /记录值过期/);
    assert.match(result.warnings[0], /本次使用源视频/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('派生物文件缺失时回落源视频并提示，不阻断', async () => {
  const dir = tempDirWithSource();
  try {
    const h = validationHarness({
      prepared: preparedRecord({ path: 'missing-derived.mp4' }),
      probeByPath: { source: PROBE_8BIT },
      dir,
    });

    const result = await h.run('export');

    assert.equal(result.videoPath, h.paths.source);
    assert.equal(result.videoSource, 'source');
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /合成源/);
    assert.match(result.warnings[0], /缺失/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prepared 指向 10 bit 文件仍拒绝出片，错误附可照抄命令', async () => {
  const dir = tempDirWithSource();
  try {
    writeFileSync(path.join(dir, 'derived.mp4'), 'fake derived');
    const h = validationHarness({
      prepared: preparedRecord(),
      probeByPath: {
        source: PROBE_8BIT,
        derived: { ...PROBE_8BIT, codecName: 'hevc', pixFmt: 'yuv420p10le', bitDepth: 10 },
      },
      dir,
    });

    await assert.rejects(
      () => h.run('export'),
      (error) => {
        assert.ok(error instanceof StageError);
        assert.equal(error.stageId, 'ffprobe');
        const text = error.messages.join('\n');
        assert.match(text, /合成源色深 10 bit（hevc yuv420p10le）/);
        assert.match(text, /ffmpeg/);
        assert.match(text, /-pix_fmt yuv420p/);
        assert.match(text, /-c:a copy/);
        // 命令必须以**源视频**为输入：合成源此刻正是需要被替换的 10 bit 派生物，
        // 拿它做 `-i` 会让命令把输出写到自己身上（评审发现的自覆盖）。
        assert.match(text, new RegExp(`-i "${h.paths.source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
        assert.ok(!text.includes(`-i "${h.paths.derived}"`), '命令的输入不能是派生物自己');
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 进程级验收：手工放一份 8 bit 副本 + 写记录，出片直接通过 ----

test('手工放置 8 bit 副本并记录后，出片通过且报告写出合成源路径；不触发转码', { timeout: 180000 }, async () => {
  const video = makeVideo({
    key: 'composite-manual-8bit', width: 1080, height: 1920, seconds: 1, fps: 30, color: '0x123456',
  });
  const projectPath = projectWithVideo(video);
  const projectDir = path.dirname(projectPath);

  // 手工复制：不调用任何转码 CLI，也不改写源视频。
  const derivedRel = derivedPath(video);
  const derived = path.join(projectDir, derivedRel);
  mkdirSync(path.dirname(derived), { recursive: true });
  copyFileSync(video, derived);
  const sourceBefore = statSync(video).mtimeMs;
  const derivedBefore = statSync(derived).mtimeMs;

  const project = JSON.parse(readFileSync(projectPath, 'utf8'));
  const measured = probeVideo(video).durationSec;
  project.sourceVideo.prepared = {
    path: derivedRel,
    sourceDurationSec: measured,
    durationSec: measured,
    bitDepth: 8,
    createdAt: '2026-12-13T00:00:00.000Z',
    params: PREPARE_ENCODE_ARGS.join(' '),
  };
  writeFileSync(projectPath, JSON.stringify(project, null, 2));

  const result = await runCliAsync([
    '--project', projectPath, '--preset', 'douyin-portrait',
    '--out', path.join(projectDir, 'out/final.mp4'),
  ]);

  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /校验通过/);
  assert.match(result.stdout, /合成源/);
  assert.ok(result.stdout.includes(derived), `报告未写出实际合成源路径：${derived}`);
  assert.ok(existsSync(path.join(projectDir, 'out/final.mp4')), '成片未写出');
  assert.equal(statSync(video).mtimeMs, sourceBefore, '源视频被改动');
  assert.equal(statSync(derived).mtimeMs, derivedBefore, '派生物被重写（发生了转码）');
  assert.doesNotMatch(result.stderr, /派生物缺失|记录值过期/);
});

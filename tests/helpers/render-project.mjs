/**
 * 真实进程出片测试的共享夹具（progress-cli / e2e-render 共用）。
 *
 * 两处原本各有一份「异步跑 CLI」与「临时工程」实现，字段完全同形；
 * 抽到这里避免两处继续分叉。仍只使用外部可见接口：临时目录 + project.json + 子进程。
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { CLI_PATH, REPO_ROOT, readValidProject } from './cli.mjs';
import { makeVideo } from './video.mjs';

/** 异步跑 CLI：`spawnSync` 会卡住事件循环，超时到点也杀不掉子进程。 */
export function runCliAsync(args, { timeoutMs = 120000, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], { cwd: REPO_ROOT, env });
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

/**
 * 临时工程：真实源视频 + 真实 TCX + 合法的 project.json。
 *
 * 素材可以由 `videoKey` 现造（1080×1920 / 30 fps），也可以传入已有 `videoPath`。
 * 路径一律相对 project.json 所在目录，与 CLI 的真实读取方式一致。
 *
 * @param {{ dirPrefix?: string, videoPath?: string|null, videoKey?: string|null,
 *           seconds?: number, fps?: number, width?: number, height?: number, color?: string,
 *           presetIds?: string[], output?: string, mutate?: (project: object) => void }} [options]
 * @returns {{ dir: string, projectPath: string, outputPath: string, videoPath: string }}
 */
export function makeRenderProject({
  dirPrefix = 'marathon-hud-render-',
  videoPath = null,
  videoKey = null,
  seconds = 1,
  fps = 30,
  width = 1080,
  height = 1920,
  color = 'black',
  presetIds = ['douyin-portrait'],
  output = './out/final.mp4',
  mutate,
} = {}) {
  let sourcePath = videoPath;
  if (sourcePath === null) {
    if (videoKey === null) {
      throw new Error('makeRenderProject 需要 videoPath 或 videoKey');
    }
    sourcePath = makeVideo({ key: videoKey, width, height, seconds, fps, color });
  }

  const dir = mkdtempSync(path.join(tmpdir(), dirPrefix));
  mkdirSync(path.join(dir, 'out'), { recursive: true });

  const project = readValidProject();
  project.targetPresets = presetIds;
  project.sourceVideo = { path: path.relative(dir, sourcePath) };
  project.tcx = { path: path.relative(dir, path.join(REPO_ROOT, 'activity_662602587.tcx')) };
  project.output = { path: output, fps, codec: 'libx264', pixFmt: 'yuv420p' };
  mutate?.(project);

  const projectPath = path.join(dir, 'project.json');
  writeFileSync(projectPath, JSON.stringify(project, null, 2));
  return { dir, projectPath, outputPath: path.resolve(dir, output), videoPath: sourcePath };
}

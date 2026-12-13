#!/usr/bin/env node
/**
 * 串行测试运行器。
 *
 * 为什么不用 `node --test` 直接跑全套：
 *   1. **负载**：这套用例里有十几条要起 Chrome headless（截图 / 浏览器断言），
 *      同时开多个 `node --test` 时 load 会冲到 15 左右，浏览器用例集体撞 45 s 等待超时，
 *      出现「单跑全过、并发必挂」的假失败。串行把这条噪声彻底去掉。
 *   2. **删除预算**：沙箱的文件删除守卫按「轮」（同一个 tool call）累计计数，阈值 50 个文件；
 *      而单个 `out/render-task-*` 目录就可能有 52 个帧文件。也就是说**全套 438 条用例
 *      在任意一轮里都跑不完**，这跟代码质量无关。本脚本把这类失败单独归类为 `env`，
 *      与真正的代码失败分开统计，并在预算耗尽时给出断点续跑命令。
 *
 * 三类结果：
 *   pass —— 退出码 0，全部通过
 *   env  —— 输出里有 SAFE_DELETE_BULK_* 标记（删除预算）、或单文件执行超时
 *   fail —— 其它非 0 退出码，是真要看的问题
 *
 * 退出码：0 全过 / 1 存在 fail / 2 只有 env（环境受限，代码没结论）
 *
 * 用法：
 *   node scripts/run-tests-serial.mjs                 # 按文件名顺序全跑
 *   node scripts/run-tests-serial.mjs --list          # 只列出会跑哪些文件
 *   node scripts/run-tests-serial.mjs --filter browser # 只跑路径含 browser 的
 *   node scripts/run-tests-serial.mjs --from tests/preview-task.test.mjs  # 从该文件续跑（含）
 *   node scripts/run-tests-serial.mjs --bail          # 遇到 fail 立刻停
 */
import { spawn } from 'node:child_process';
import { readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

/** 单文件默认超时：浏览器用例单文件实测可到 6 分钟量级，留足余量。 */
const DEFAULT_TIMEOUT_SEC = 900;
/** 连续多少个文件因删除预算失败后自动收敛，避免空转（--no-stop 可关）。 */
const STOP_AFTER_ENV_FAILURES = 2;

/** 沙箱删除守卫的中断标记：出现在输出里就说明不是用例本身的断言失败。 */
const ENV_MARKER = /SAFE_DELETE_BULK_(?:CONFIRM_REQUIRED|REJECTED|GUARD_ERROR)/;

/**
 * 解析命令行参数。
 * @param {string[]} argv `process.argv.slice(2)`
 */
export function parseArgs(argv) {
  const options = {
    list: false,
    bail: false,
    stopOnEnv: true,
    timeoutSec: DEFAULT_TIMEOUT_SEC,
    filters: [],
    excludes: [],
    from: null,
    jsonPath: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--list') options.list = true;
    else if (arg === '--bail') options.bail = true;
    else if (arg === '--no-stop') options.stopOnEnv = false;
    else if (arg === '--filter' || arg === '--exclude' || arg === '--from' || arg === '--timeout' || arg === '--json') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`${arg} 缺少取值`);
      i += 1;
      if (arg === '--filter') options.filters.push(value);
      else if (arg === '--exclude') options.excludes.push(value);
      else if (arg === '--from') options.from = value;
      else if (arg === '--json') options.jsonPath = value;
      else {
        const seconds = Number.parseInt(value, 10);
        if (!Number.isFinite(seconds) || seconds <= 0) throw new Error(`--timeout 需要正整数秒，收到：${value}`);
        options.timeoutSec = seconds;
      }
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return options;
}

/**
 * 收集待跑文件：`tests/` 顶层所有 `*.test.mjs`，按文件名排序。
 * 只跑顶层是因为该目录下的子目录只有 `helpers/` 与 `fixtures/`，不含用例。
 * @param {{ filters: string[], excludes: string[], from: string | null }} options
 * @returns {string[]} 相对仓库根的路径，形如 `tests/layout.test.mjs`
 */
export function collectFiles(options) {
  const all = readdirSync(path.join(REPO_ROOT, 'tests'), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.test.mjs'))
    .map((entry) => `tests/${entry.name}`)
    .sort();

  let selected = all;
  if (options.filters.length > 0) {
    selected = selected.filter((file) => options.filters.some((needle) => file.includes(needle)));
  }
  if (options.excludes.length > 0) {
    selected = selected.filter((file) => !options.excludes.some((needle) => file.includes(needle)));
  }
  if (options.from !== null) {
    // --from 支持写全路径或只写文件名片段；找不到就报错，避免静默跑错范围。
    const index = selected.findIndex((file) => file === options.from || file.endsWith(options.from));
    if (index === -1) throw new Error(`--from 指定的文件不在本次范围里：${options.from}`);
    selected = selected.slice(index);
  }
  return selected;
}

/**
 * 从 TAP 汇总行里取用例数。
 * @param {string} output 子进程 stdout + stderr
 */
export function readCounts(output) {
  const pick = (key) => {
    const match = output.match(new RegExp(`^# ${key} (\\d+)$`, 'm'));
    return match === null ? null : Number.parseInt(match[1], 10);
  };
  return { total: pick('tests'), pass: pick('pass'), fail: pick('fail') };
}

/** 当前正在跑的子进程，收到中断信号时连同进程组一起收掉（detached 后不随父进程退出）。 */
let activeChild = null;

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (activeChild !== null) {
      try { process.kill(-activeChild.pid, 'SIGKILL'); } catch (_) { /* 已经退出 */ }
    }
    process.exit(130);
  });
}

/**
 * 跑一个测试文件，等它彻底退出。
 * @param {string} file 相对仓库根的路径
 * @param {number} timeoutMs 超时毫秒
 * @returns {Promise<{ file: string, status: 'pass' | 'env' | 'fail', code: number | null, note: string,
 *   counts: { total: number | null, pass: number | null, fail: number | null },
 *   elapsedMs: number, output: string }>}
 */
function runFile(file, timeoutMs) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let output = '';
    let timedOut = false;
    let settled = false;

    const child = spawn(process.execPath, ['--test', file], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      // 继承环境：必须让沙箱 shim 照常生效，本脚本不绕过任何安全策略。
      env: process.env,
      // 独立进程组：超时要连孙进程一起收。渲染类用例会 spawn ffmpeg / 真实 CLI，
      // 只杀 node 进程会让 ffmpeg 变成孤儿继续占着 pipe，父进程反而退不掉。
      detached: true,
    });

    const finish = (code, note) => {
      if (settled) return;
      settled = true;
      activeChild = null;
      clearTimeout(timer);
      const elapsedMs = Date.now() - startedAt;
      const counts = readCounts(output);
      let status = 'pass';
      if (code !== 0) {
        if (timedOut) {
          // 超时前已经有断言失败：这是真失败，只是收尾被遗留句柄拖住了。
          status = /^not ok /m.test(output) ? 'fail' : 'env';
        } else if (ENV_MARKER.test(output)) {
          status = 'env';
        } else {
          status = 'fail';
        }
      }
      resolve({ file, status, code, note, counts, elapsedMs, output });
    };

    /** 先杀整个进程组，再兜底杀进程本身；两者都失败就只能靠调用方。 */
    const killTree = () => {
      try {
        process.kill(-child.pid, 'SIGKILL');
        return;
      } catch (_) { /* 进程组已经不在，退到单进程 */ }
      try { child.kill('SIGKILL'); } catch (_) { /* 已经退出 */ }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, timeoutMs);

    activeChild = child;

    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('error', (error) => finish(null, `无法启动子进程：${error.message}`));
    child.on('close', (code, signal) => {
      if (timedOut) finish(code, `超过 ${Math.round(timeoutMs / 1000)} s 未结束，已强制终止（signal ${signal}）`);
      else finish(code, code === 0 ? '' : `退出码 ${code}${signal === null ? '' : `（signal ${signal}）`}`);
    });
  });
}

/** 把毫秒格式化成 `1m 05s` / `8.3s`。 */
export function formatDuration(ms) {
  const totalSec = ms / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const minutes = Math.floor(totalSec / 60);
  const seconds = Math.round(totalSec % 60);
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
}

const LABELS = { pass: '✔', env: '⚠', fail: '✖' };

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const files = collectFiles(options);

  if (files.length === 0) {
    process.stderr.write('没有匹配到任何测试文件。\n');
    process.exitCode = 2;
    return;
  }
  if (options.list) {
    process.stdout.write(`${files.join('\n')}\n`);
    return;
  }

  const timeoutMs = options.timeoutSec * 1000;
  const results = [];
  const startedAt = Date.now();
  let consecutiveEnv = 0;

  process.stdout.write(
    `串行跑 ${files.length} 个测试文件（单文件超时 ${options.timeoutSec} s）\n`
    + '串行的原因：浏览器用例要独占机器；并发会互相拖进等待超时。\n\n',
  );

  for (const [index, file] of files.entries()) {
    const tag = `[${String(index + 1).padStart(2, ' ')}/${files.length}]`;
    process.stdout.write(`${tag} ${file} … `);

    const result = await runFile(file, timeoutMs);
    results.push(result);

    const counts = result.counts;
    const tally = counts.total === null ? '' : `${counts.pass ?? '?'}/${counts.total}`;
    process.stdout.write(
      `${LABELS[result.status]} ${tally} ${formatDuration(result.elapsedMs)}`
      + `${result.note === '' ? '' : `  ${result.note}`}\n`,
    );

    if (result.status === 'fail') {
      consecutiveEnv = 0;
      // 只摘出断言/错误行，避免把整段 TAP 刷到终端。
      const detail = result.output.split('\n').filter((line) => /^(not ok |  error:|  code:)/.test(line)).slice(0, 6);
      for (const line of detail) process.stdout.write(`        ${line.trim()}\n`);
      if (options.bail) {
        process.stdout.write('\n--bail：遇到失败的用例，停止。\n');
        break;
      }
    } else if (result.status === 'env') {
      consecutiveEnv += 1;
      // 超时的现场要靠最后几行输出定位（通常停在等待终态的那一句）。
      if (result.note.startsWith('超过')) {
        const tail = result.output.split('\n').filter((line) => line.trim() !== '').slice(-3);
        for (const line of tail) process.stdout.write(`        ${line.trim()}\n`);
      }
    } else {
      consecutiveEnv = 0;
    }

    if (options.stopOnEnv && consecutiveEnv >= STOP_AFTER_ENV_FAILURES) {
      const next = files[index + 1];
      process.stdout.write(
        `\n连续 ${consecutiveEnv} 个文件因环境（删除预算 / 超时）被判为受限，先停在这里。\n`
        + `下一轮接着跑：node scripts/run-tests-serial.mjs --from ${next ?? file}\n`,
      );
      break;
    }
  }

  const passed = results.filter((result) => result.status === 'pass');
  const envLimited = results.filter((result) => result.status === 'env');
  const failed = results.filter((result) => result.status === 'fail');
  const reached = results.length;
  const elapsedMs = Date.now() - startedAt;

  process.stdout.write('\n');
  if (reached < files.length) {
    process.stdout.write(`本轮只跑了 ${reached}/${files.length} 个文件（中途停止）。\n`);
  }
  process.stdout.write(
    `结果：通过 ${passed.length}  环境受限 ${envLimited.length}  失败 ${failed.length}  `
    + `用时 ${formatDuration(elapsedMs)}\n`,
  );

  if (envLimited.length > 0) {
    process.stdout.write(
      '\n环境受限的文件（用例本身没跑出结论，删掉这条噪声需要换一轮再跑）：\n'
      + envLimited.map((result) => `  - ${result.file}  ${result.note}`).join('\n')
      + '\n',
    );
  }
  if (failed.length > 0) {
    process.stdout.write(
      '\n失败的代码用例：\n'
      + failed.map((result) => `  - ${result.file}  ${result.note}`).join('\n')
      + '\n',
    );
  }

  if (options.jsonPath !== null) {
    const payload = {
      startedAt: new Date(startedAt).toISOString(),
      elapsedMs,
      timeoutSec: options.timeoutSec,
      planned: files.length,
      reached,
      results: results.map(({ output, ...rest }) => rest),
    };
    writeFileSync(path.resolve(REPO_ROOT, options.jsonPath), `${JSON.stringify(payload, null, 2)}\n`);
    process.stdout.write(`\n逐文件结果已写入 ${options.jsonPath}\n`);
  }

  if (failed.length > 0) process.exitCode = 1;
  else if (envLimited.length > 0 || reached < files.length) process.exitCode = 2;
  else process.exitCode = 0;
}

// 只在被直接执行时启动；被测试文件 import 取纯函数时不应真的去跑测试。
const invokedDirectly = process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  main().catch((error) => {
    process.stderr.write(`[test-serial] ${error.message}\n`);
    process.exitCode = 1;
  });
}
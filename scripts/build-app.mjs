/**
 * 生成 macOS 应用包：`马拉松 HUD.app`。
 *
 * 只用到系统自带的 `iconutil`，图标本身由 scripts/app-icon.mjs 用 @napi-rs/canvas 画，
 * 不引入任何打包器。产物是可双击的目录束：
 *
 *   马拉松 HUD.app/Contents/
 *     Info.plist          ← CFBundleExecutable = launch
 *     MacOS/launch        ← 定位 node → exec scripts/app-launch.mjs
 *     Resources/AppIcon.icns
 *
 * 用法：node scripts/build-app.mjs [输出路径]
 * 重新构建会整包替换（先删后建），因此不要往包里手写东西。
 */
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { renderIconPng } from './app-icon.mjs';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const APP_NAME = '马拉松 HUD';
const BUNDLE_ID = 'local.marathon-hud.editor';

/** iconutil 要求的尺寸与文件名，一一对应 AppIcon.icns 里的槽位。 */
const ICON_SLOTS = [
  [16, 'icon_16x16.png'],
  [32, 'icon_16x16@2x.png'],
  [32, 'icon_32x32.png'],
  [64, 'icon_32x32@2x.png'],
  [128, 'icon_128x128.png'],
  [256, 'icon_128x128@2x.png'],
  [256, 'icon_256x256.png'],
  [512, 'icon_256x256@2x.png'],
  [512, 'icon_512x512.png'],
  [1024, 'icon_512x512@2x.png'],
];

/** POSIX 单引号转义：仓库路径可能含空格或引号。 */
function shQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

function infoPlist() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>${APP_NAME}</string>
  <key>CFBundleDisplayName</key><string>${APP_NAME}</string>
  <key>CFBundleIdentifier</key><string>${BUNDLE_ID}</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>launch</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.video</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
`;
}

/**
 * 启动脚本：Finder 启动时 PATH 只有 `/usr/bin:/bin`，所以 node 必须显式定位。
 *
 * 关键约束：**必须排除 WorkBuddy / 其它宿主自带的受管 node**。那类 node 的 `fs`
 * 走宿主 broker 通道，离开宿主会话后 `createReadStream` 会直接抛
 * 「execution attempt 不存在或已关闭」，表现为页面全白但 /api/ping 正常。
 *
 * 末尾用 `exec`，让本进程直接变成 node —— Dock 退出与 SIGTERM 打在同一个 pid 上，
 * 中间不留一层 shell，也就不会有「关了窗口进程还在」的半死状态。
 */
function launchScript() {
  const lines = [
    '#!/bin/sh',
    '# 由 scripts/build-app.mjs 生成，不要手改；改模板后重新运行 npm run app。',
    'set -u',
    '',
    `REPO=${shQuote(REPO_ROOT)}`,
    'LOG_DIR="$REPO/.workbuddy/logs"',
    'LOG="$LOG_DIR/app.log"',
    '',
    '# 从终端 / 自动化环境启动时，NODE_OPTIONS 里可能挂着宿主的 --require 钩子（fs 走 broker，',
    '# 宿主会话结束后 createReadStream 直接抛错）。GUI 应用不该继承这类注入，一律清掉。',
    'unset NODE_OPTIONS NODE_REPL_EXTERNAL_MODULE 2>/dev/null || true',
    '',
    '# 受管 node（宿主注入的运行时）在宿主会话之外读不了文件，一律跳过。',
    'is_managed_node() {',
    '  case "$1" in',
    '    ""|*/.workbuddy/*|*WorkBuddy.app/*) return 0 ;;',
    '  esac',
    '  return 1',
    '}',
    '',
    '# Finder 启动时 PATH 只有 /usr/bin:/bin，而 ffmpeg / ffprobe 通常装在 /usr/local/bin（',
    '# 或 Apple Silicon 的 /opt/homebrew/bin）。cli/ffprobe.mjs 与 cli/ffmpeg.mjs 都是裸名 spawn，',
    '# 不把这两个目录补进 PATH 就会得到「spawnSync ffprobe ENOENT」——探测、出片、抽帧预览一起坏。',
    '# 前置而非替换：/usr/bin 等系统路径仍然保留，用户自己的 PATH 追加在后。',
    'PATH="/usr/local/bin:/opt/homebrew/bin:/opt/local/bin:$PATH"',
    'export PATH',
    '',
    'pick_node() {',
    '  nvm_node="$(ls -d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -1)"',
    '  for candidate in \\',
    '    "$nvm_node" \\',
    '    /opt/homebrew/bin/node \\',
    '    /usr/local/bin/node \\',
    '    "$HOME/.volta/bin/node" \\',
    '    "$HOME/.local/bin/node" \\',
    '    /opt/local/bin/node',
    '  do',
    '    if is_managed_node "$candidate"; then continue; fi',
    '    if [ -x "$candidate" ]; then printf \'%s\' "$candidate"; return 0; fi',
    '  done',
    '  from_path="$(command -v node 2>/dev/null || true)"',
    '  if [ -n "$from_path" ] && ! is_managed_node "$from_path" && [ -x "$from_path" ]; then',
    '    printf \'%s\' "$from_path"; return 0',
    '  fi',
    '  return 1',
    '}',
    '',
    'NODE="$(pick_node)"',
    'if [ -z "$NODE" ]; then',
    '  /usr/bin/osascript -e \'display alert "找不到可用的 Node.js" message "「马拉松 HUD」需要系统安装的 Node.js（nvm 或官方安装包）才能启动编辑器。请先安装 Node.js 后重试。" as critical\' >/dev/null 2>&1',
    '  exit 1',
    'fi',
    '',
    'if ! mkdir -p "$LOG_DIR" 2>/dev/null; then',
    '  LOG="${TMPDIR:-/tmp}/marathon-hud.log"',
    'fi',
    '',
    'echo "[$(date +%H:%M:%S)] 使用 node：$NODE"',
    '',
    '# exec：本进程即 node，退出信号直达服务进程，不留中间 shell。',
    'exec "$NODE" "$REPO/scripts/app-launch.mjs" >>"$LOG" 2>&1',
    '',
  ];
  return lines.join('\n');
}

/**
 * @param {string} [outPath] 应用包输出路径，默认放在仓库根。
 * @returns {Promise<string>} 应用包的绝对路径
 */
export async function buildApp(outPath = path.join(REPO_ROOT, `${APP_NAME}.app`)) {
  const bundle = path.resolve(outPath);
  const contents = path.join(bundle, 'Contents');
  const resources = path.join(contents, 'Resources');
  const macos = path.join(contents, 'MacOS');
  const iconset = path.join(await mkdtemp(path.join(os.tmpdir(), 'hud-icon-')), 'AppIcon.iconset');

  await rm(bundle, { recursive: true, force: true });
  await mkdir(resources, { recursive: true });
  await mkdir(macos, { recursive: true });
  await mkdir(iconset, { recursive: true });

  // 图标：每个尺寸单独绘制，比拿 1024 缩下去更锐利（小尺寸线条不至于灰掉）。
  for (const [size, name] of ICON_SLOTS) {
    await writeFile(path.join(iconset, name), renderIconPng(size));
  }
  execFileSync('iconutil', ['-c', 'icns', iconset, '-o', path.join(resources, 'AppIcon.icns')]);
  await rm(path.dirname(iconset), { recursive: true, force: true });

  await writeFile(path.join(contents, 'Info.plist'), infoPlist());
  const launcher = path.join(macos, 'launch');
  await writeFile(launcher, launchScript());
  await chmod(launcher, 0o755);

  return bundle;
}

if (import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const target = await buildApp(process.argv[2]);
  console.log(`已生成 ${target}`);
  console.log(`启动：双击它，或 open ${shQuote(target)}`);
}

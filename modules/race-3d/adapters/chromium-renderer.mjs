/**
 * Chromium / WebGL 渲染适配器（ADR-0026 决策 9）。
 *
 * 用 puppeteer-core 驱动本机 Chrome，加载 Three.js 场景，按 frameIndex 逐帧
 * 调用 renderFrame(index) 读回 RGBA。与 fake-renderer 共用契约，上层（帧流、
 * FFmpeg）不感知底层是 GPU 还是假实现。
 *
 * 本地 HTTP 服务只把 ES module（three / 地理适配纯函数）、场景页和可选的本机
 * Scene Package 文件喂给浏览器——正式出片不依赖任何运行时在线请求（ADR-0025
 * 决策 3），这里的服务是纯 127.0.0.1 文件服务。
 */
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..');
const SCENE_DIR = path.resolve(HERE, '..', 'scene');
const GEO_DIR = path.resolve(HERE, '..', 'geo');
const CAMERA_DIR = path.resolve(HERE, '..', 'camera');
const THREE_BUILD = path.join(REPO_ROOT, 'node_modules', 'three', 'build');

export const DEFAULT_CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

/** Chrome headless 的软件 WebGL 参数：SwiftShader 让无 GPU 环境也能确定性出帧。 */
const CHROME_ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--use-gl=angle',
  '--use-angle=swiftshader',
  '--enable-unsafe-swiftshader',
];

const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.geojson': 'application/json',
};

/**
 * 本地静态文件服务：白名单路由，Scene Package 目录（若提供）只能经 /pkg/ 读取。
 * @param {{packageDir?: string|null, timelinePath?: string|null, replayPath?: string|null}} [options]
 */
export function createSceneServer({ packageDir = null, timelinePath = null, replayPath = null } = {}) {
  const fixedRoutes = new Map([
    ['/scene.html', path.join(SCENE_DIR, 'scene.html')],
    ['/package-scene.html', path.join(SCENE_DIR, 'package-scene.html')],
    ['/three/three.module.js', path.join(THREE_BUILD, 'three.module.js')],
    ['/three/three.core.js', path.join(THREE_BUILD, 'three.core.js')],
    ['/geo/coordinate.mjs', path.join(GEO_DIR, 'coordinate.mjs')],
    ['/geo/model.mjs', path.join(GEO_DIR, 'model.mjs')],
    ['/geo/adapter.mjs', path.join(GEO_DIR, 'adapter.mjs')],
    ['/camera/model.mjs', path.join(CAMERA_DIR, 'model.mjs')],
    ['/camera/evaluator.mjs', path.join(CAMERA_DIR, 'evaluator.mjs')],
  ]);
  if (timelinePath !== null) fixedRoutes.set('/camera/camera.json', path.resolve(timelinePath));
  if (replayPath !== null) fixedRoutes.set('/replay/replay.json', path.resolve(replayPath));
  const packageRoot = packageDir === null ? null : path.resolve(packageDir);

  function resolveRoute(pathname) {
    const fixed = fixedRoutes.get(pathname);
    if (fixed !== undefined) return fixed;
    if (packageRoot !== null && pathname.startsWith('/pkg/')) {
      const relative = decodeURIComponent(pathname.slice('/pkg/'.length));
      const resolved = path.resolve(packageRoot, relative);
      if (resolved === packageRoot || resolved.startsWith(`${packageRoot}${path.sep}`)) return resolved;
    }
    return null;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const file = resolveRoute(url.pathname);
    if (file === null) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    try {
      const body = await readFile(file);
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream' });
      res.end(body);
    } catch (error) {
      res.writeHead(500);
      res.end(String(error));
    }
  });
  return server;
}

/**
 * 创建 Chromium/WebGL 渲染器（异步工厂：需启动浏览器与本地服务）。
 *
 * @param {object} spec createFrameSpec 的返回值
 * @param {{
 *   chromePath?: string, headless?: boolean|string, puppeteerImpl?: object,
 *   serverImpl?: object, scenePage?: string, packageDir?: string|null,
 *   timelinePath?: string|null, replayPath?: string|null,
 *   pageSetup?: (page: object) => Promise<void>|void,
 * }} [options]
 */
export async function createChromiumRenderer(spec, options = {}) {
  const {
    chromePath = DEFAULT_CHROME_PATH,
    headless = 'shell',
    puppeteerImpl = puppeteer,
    serverImpl = null,
    scenePage = 'scene.html',
    packageDir = null,
    timelinePath = null,
    replayPath = null,
    pageSetup = null,
  } = options;

  const server = serverImpl ?? createSceneServer({ packageDir, timelinePath, replayPath });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();

  let browser;
  try {
    browser = await puppeteerImpl.launch({
      executablePath: chromePath,
      headless,
      args: CHROME_ARGS,
    });
    const page = await browser.newPage();
    if (pageSetup !== null) await pageSetup(page);
    await page.setViewport({ width: spec.width, height: spec.height, deviceScaleFactor: 1 });
    const query = new URLSearchParams({ w: String(spec.width), h: String(spec.height), fps: String(spec.fps) });
    if (packageDir !== null) query.set('pkg', '/pkg/manifest.json');
    if (timelinePath !== null) query.set('camera', '/camera/camera.json');
    if (replayPath !== null) query.set('replay', '/replay/replay.json');
    await page.goto(`http://127.0.0.1:${port}/${scenePage}?${query}`, { waitUntil: 'load' });
    await page.waitForFunction(
      'window.__race3dReady && (window.__race3dReady().ready === true || window.__race3dReady().error)',
      { timeout: 30_000 },
    );
    const ready = await page.evaluate('window.__race3dReady()');
    if (!ready.ready) throw new Error(`场景初始化失败: ${ready.error}`);
    const meta = await page.evaluate('window.__race3d.meta');

    let framesRendered = 0;
    return {
      spec,
      meta,

      renderFrame(frameIndex) {
        const base64 = page.evaluate((index) => window.__race3d.renderFrame(index), frameIndex);
        // page.evaluate 是异步的；这里用 thenable 包装由 runFrameStream 的 Promise 分支处理。
        return Promise.resolve(base64).then((value) => {
          framesRendered += 1;
          const buf = Buffer.from(value, 'base64');
          if (buf.length !== spec.bytesPerFrame) {
            throw new Error(`WebGL readback 字节数 ${buf.length}，期望 ${spec.bytesPerFrame}`);
          }
          return buf;
        });
      },

      stats() {
        return { framesRendered };
      },

      /** 指定帧的相机位姿，与 Node 端 evaluateTimeline 共用求值器。 */
      cameraPose(frameIndex) {
        return page.evaluate((index) => window.__race3d.cameraPose(index), frameIndex);
      },

      /** 场景包加载后的规模统计（分块/可见块/对象/三角形）。 */
      sceneStats() {
        return page.evaluate('window.__race3d.stats ? window.__race3d.stats() : null');
      },

      /** 释放场景几何/材质与纹理，供单测验证与长任务资源边界使用。 */
      disposeScene() {
        return page.evaluate('window.__race3d.dispose ? window.__race3d.dispose() : null');
      },

      /** 抽取当前 canvas 的截图，用于人工核验场景包加载结果。 */
      screenshot(outputPath) {
        return page.screenshot({ path: outputPath });
      },

      async close() {
        await browser.close();
        await new Promise((resolve) => server.close(resolve));
      },
    };
  } catch (error) {
    if (browser) await browser.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    throw error;
  }
}

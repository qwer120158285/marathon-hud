/**
 * Chromium / WebGL 渲染适配器（ADR-0026 决策 9）。
 *
 * 用 puppeteer-core 驱动本机 Chrome，加载最小 Three.js 场景，按 frameIndex 逐帧
 * 调用 renderFrame(index) 读回 RGBA。与 fake-renderer 共用契约，上层（帧流、FFmpeg）
 * 不感知底层是 GPU 还是假实现。
 *
 * 一个本地 HTTP 服务只用于把 ES module（three.module.js / three.core.js）和场景页
 * 喂给浏览器——正式出片不依赖任何运行时在线请求（ADR-0025 决策 3），这里的服务
 * 是纯本地 127.0.0.1 文件服务。
 */
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..');
const SCENE_DIR = path.resolve(HERE, '..', 'scene');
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

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript' };

/** 本地静态文件服务：只允许场景目录与 three 构建目录下的文件。 */
export function createSceneServer() {
  const routes = new Map([
    ['/scene.html', path.join(SCENE_DIR, 'scene.html')],
    ['/three/three.module.js', path.join(THREE_BUILD, 'three.module.js')],
    ['/three/three.core.js', path.join(THREE_BUILD, 'three.core.js')],
  ]);
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const file = routes.get(url.pathname);
    if (file === undefined) {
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
 *   serverImpl?: object,
 * }} [options]
 */
export async function createChromiumRenderer(spec, options = {}) {
  const {
    chromePath = DEFAULT_CHROME_PATH,
    headless = 'shell',
    puppeteerImpl = puppeteer,
    serverImpl = null,
  } = options;

  const server = serverImpl ?? createSceneServer();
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
    await page.setViewport({ width: spec.width, height: spec.height, deviceScaleFactor: 1 });
    await page.goto(
      `http://127.0.0.1:${port}/scene.html?w=${spec.width}&h=${spec.height}&fps=${spec.fps}`,
      { waitUntil: 'load' },
    );
    await page.waitForFunction('window.__race3dReady && window.__race3dReady().ready === true', {
      timeout: 30_000,
    });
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

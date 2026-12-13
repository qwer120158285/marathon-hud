/**
 * 素材浏览端点的行为测试（进程内 HTTP 服务 + fetch）。
 *
 * 只断言外部可见的 HTTP 语义与磁盘上的配置：响应形状、授权范围、403 原因、
 * 端点只读。浏览器面板的可见性由 editor-browser.test.mjs 的冒烟用例覆盖。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseAllowRoots, startEditorServer } from '../editor/serve.mjs';
import { removeQuietly } from './helpers/cleanup.mjs';

const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));
const VALID_PROJECT = readFileSync(path.join(FIXTURES, 'project.valid.json'), 'utf8');

async function withServer(t, options, run) {
  const handle = await startEditorServer(options);
  t.after(() => handle.close());
  return run(handle);
}

/**
 * 一个授权根 + 一个授权外的目录。根里放目录、视频、TCX、普通文件、越界符号链接，
 * 以及一份 project.json 用来证明浏览端点只读。
 */
function browseFixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'hud-asset-root-'));
  const outside = mkdtempSync(path.join(tmpdir(), 'hud-asset-out-'));
  t.after(() => {
    removeQuietly(t, root);
    removeQuietly(t, outside);
  });

  writeFileSync(path.join(root, 'project.json'), VALID_PROJECT);
  mkdirSync(path.join(root, 'clips'));
  writeFileSync(path.join(root, 'clips', 'run.mp4'), 'fake-video');
  writeFileSync(path.join(root, 'clips', 'notes.txt'), 'just notes');
  writeFileSync(path.join(root, 'activity.tcx'), '<TrainingCenterDatabase/>');
  writeFileSync(path.join(outside, 'secret.mp4'), 'SECRET-OUTSIDE-CONTENT');
  mkdirSync(path.join(outside, 'recordings'));
  writeFileSync(path.join(outside, 'recordings', 'ride.mov'), 'fake-mov');
  symlinkSync(outside, path.join(root, 'escape'));

  return { root, outside };
}

const browseUrl = (server, dir) => `${server.url}/api/asset/browse?dir=${encodeURIComponent(dir)}`;

test('默认从授权根浏览：根列表为真实路径，表项自带可选标记且配置未被改动', async (t) => {
  const { root } = browseFixture(t);
  await withServer(t, { root }, async (server) => {
    const response = await fetch(`${server.url}/api/asset/browse`);
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.deepEqual(body.roots, [realpathSync(root)]);
    assert.equal(body.dir, '');

    const byName = Object.fromEntries(body.entries.map((entry) => [entry.name, entry]));
    assert.deepEqual(byName.clips, { name: 'clips', path: 'clips', type: 'dir', selectable: false });
    assert.deepEqual(byName['activity.tcx'], {
      name: 'activity.tcx', path: 'activity.tcx', type: 'file', selectable: true,
    });
    assert.deepEqual(byName['project.json'], {
      name: 'project.json', path: 'project.json', type: 'file', selectable: false,
    });
    // 越界符号链接仍被列出（不让人以为漏了），但绝不可选。
    assert.equal(byName.escape.type, 'file');
    assert.equal(byName.escape.selectable, false);

    // 端点只读：磁盘上的 project.json 一字未改。
    assert.equal(readFileSync(path.join(root, 'project.json'), 'utf8'), VALID_PROJECT);
  });
});

test('进入子目录：表项 path 仍以授权根为基准，视频可选、普通文件不可选', async (t) => {
  const { root } = browseFixture(t);
  await withServer(t, { root }, async (server) => {
    const response = await fetch(browseUrl(server, 'clips'));
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.dir, 'clips');
    assert.deepEqual(body.entries, [
      { name: 'notes.txt', path: 'clips/notes.txt', type: 'file', selectable: false },
      { name: 'run.mp4', path: 'clips/run.mp4', type: 'file', selectable: true },
    ]);
  });
});

test('parseAllowRoots 可重复参数去重解析为真实路径，且始终保留默认仓库根', (t) => {
  const { root, outside } = browseFixture(t);
  const argv = [
    '--port', '8000', '--allow-root', root, '--allow-root', outside, '--allow-root', root,
  ];

  assert.deepEqual(parseAllowRoots(argv, [root]), [realpathSync(root), realpathSync(outside)]);
  // 关键回归：只声明一个外部根时，默认仓库根不能被替换掉。
  assert.deepEqual(
    parseAllowRoots(['--allow-root', outside], [root]),
    [realpathSync(root), realpathSync(outside)],
  );
  assert.deepEqual(parseAllowRoots([], [root]), [realpathSync(root)]);
  assert.throws(() => parseAllowRoots(['--allow-root']), /需要一个目录参数/);
});

test('外部 --allow-root 追加到默认根：仓库内外目录都能浏览', async (t) => {
  const { root, outside } = browseFixture(t);
  const allowRoots = parseAllowRoots(['--allow-root', outside], [root]);
  assert.deepEqual(allowRoots, [realpathSync(root), realpathSync(outside)]);

  await withServer(t, { root, allowRoots }, async (server) => {
    const inside = await fetch(browseUrl(server, 'clips'));
    assert.equal(inside.status, 200, '仓库根内的目录在追加外部根后仍应可浏览');
    assert.equal((await inside.json()).dir, 'clips');

    const external = await fetch(browseUrl(server, 'recordings'));
    assert.equal(external.status, 200, '新声明的外部根应可浏览');
    assert.equal((await external.json()).dir, 'recordings');
  });
});

test('多个授权根都出现在真实路径列表里，可浏览只存在于另一根下的目录', async (t) => {
  const { root, outside } = browseFixture(t);
  await withServer(t, { root, allowRoots: [root, outside] }, async (server) => {
    const listing = await (await fetch(`${server.url}/api/asset/browse`)).json();
    assert.deepEqual(listing.roots, [realpathSync(root), realpathSync(outside)]);

    const response = await fetch(browseUrl(server, 'recordings'));
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.dir, 'recordings');
    assert.deepEqual(body.entries, [
      { name: 'ride.mov', path: 'recordings/ride.mov', type: 'file', selectable: true },
    ]);
  });
});

test('越界目录：.. 归一化与绝对路径都返回 403 与具体原因，不泄漏外部内容', async (t) => {
  const { root, outside } = browseFixture(t);
  const outsideRelative = path.relative(root, outside);
  await withServer(t, { root }, async (server) => {
    for (const value of ['..', '../', outsideRelative, '/etc/passwd', '/private/tmp']) {
      const response = await fetch(browseUrl(server, value));
      const body = await response.json();
      assert.equal(response.status, 403, value);
      assert.equal(body.ok, false, value);
      assert.ok(Array.isArray(body.errors) && body.errors.length > 0, value);
      assert.match(body.errors.join('\n'), /越界|授权/, value);
      assert.doesNotMatch(JSON.stringify(body), /root:/, value);
    }
  });
});

test('符号链接指向授权根之外：403 且响应不含外部文件内容，配置只读', async (t) => {
  const { root } = browseFixture(t);
  await withServer(t, { root }, async (server) => {
    const response = await fetch(browseUrl(server, 'escape'));
    const body = await response.json();

    assert.equal(response.status, 403);
    assert.equal(body.ok, false);
    assert.match(body.errors.join('\n'), /真实路径|越界/);
    assert.doesNotMatch(JSON.stringify(body), /SECRET-OUTSIDE-CONTENT/);
    assert.equal(readFileSync(path.join(root, 'project.json'), 'utf8'), VALID_PROJECT);
  });
});

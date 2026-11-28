/**
 * 渲染进程组与落盘监管记录（#36 / ADR-0008）。
 *
 * 接缝：HTTP + 文件系统事实 + 真实进程。断言的全是外部可观察的东西——
 * 服务返回的任务里有没有 `pgid` / `runId`、`out/.render-state/runs/` 里有没有记录、
 * 记录里的 pid 是否真的是一个独立进程组的组长、终态后记录是否落定。
 *
 * 期望值来源：`docs/service-supervision.md` §2（进程形态）与 §3（位置、字段、写入时机）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { makeVideo } from './helpers/video.mjs';
import {
  getRender, groupAlive, postRender, renderRoot, waitTerminal, withServer,
} from './helpers/render-task.mjs';

test('渲染以独立进程组启动：202 返回前记录已落盘，终态后记录落定、进程组消失', { timeout: 180000 }, async (t) => {
  const video = makeVideo({
    key: 'render-supervision-record', width: 1080, height: 1920, seconds: 2, color: '0x2E8B57',
  });
  const root = renderRoot(t, { video });
  await withServer(t, { root }, async (server) => {
    const started = await postRender(server, {
      project: 'project.json', preset: 'douyin-portrait', out: './out/final.mp4',
    });
    assert.equal(started.status, 202);

    const task = started.body.task;
    assert.equal(typeof task.runId, 'string', `任务缺少 runId：${JSON.stringify(task)}`);
    assert.equal(typeof task.pgid, 'number');
    assert.ok(task.pgid > 0);

    // 202 已经返回：记录此刻必须已经在磁盘上（写入先于响应，不是异步补写）。
    const recordPath = path.join(root, 'out/.render-state/runs', `${task.runId}.json`);
    assert.ok(existsSync(recordPath), `记录未在 202 前落盘：${recordPath}`);
    const record = JSON.parse(readFileSync(recordPath, 'utf8'));
    assert.equal(record.phase, 'running');
    assert.equal(record.runId, task.runId);
    assert.equal(record.servicePid, process.pid, '记录应写明启动本次渲染的服务进程');
    assert.equal(record.cliPid, task.pgid, 'detached 下 CLI 自建进程组，pid 应等于 pgid');
    assert.equal(record.pgid, task.pgid);
    assert.equal(record.targetPath, task.out);
    assert.match(record.tempPath, /\.partial-/);
    assert.match(record.commandMatch, /cli[\\/]render\.mjs$/, '记录应写明对账用的命令标识');
    assert.equal(record.preset, 'douyin-portrait');
    assert.ok(record.startedAt);

    // 进程组真实存在：说明 CLI 确实是 detached 启动的组长（否则它会落在服务的组里）。
    assert.ok(groupAlive(task.pgid), `渲染 CLI 应在独立进程组内运行：pgid=${task.pgid}`);

    const finished = (await waitTerminal(server)).task;
    assert.equal(finished.status, 'success', JSON.stringify(finished));

    // 终态：记录落定（不留 running 残局），进程组随之消失。
    const settled = JSON.parse(readFileSync(recordPath, 'utf8'));
    assert.equal(settled.phase, 'finished');
    assert.equal(settled.exit?.code, 0);
    assert.ok(settled.finishedAt);
    assert.equal(groupAlive(task.pgid), false, '任务结束后不应留下渲染进程组');
    assert.ok(existsSync(finished.out), '成片应已落盘');
    assert.deepEqual((await getRender(server)).body.task, finished);
  });
});

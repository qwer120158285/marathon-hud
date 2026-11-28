/**
 * 暂停 / 恢复控制面（#38 / ADR-0009 暂停一节）的单元测试。
 *
 * 这里只测「纯控制逻辑」：信号顺序、确认后才改状态、幂等、并发串行化、
 * 组状态解析。HTTP 端到端行为在 `render-pause.test.mjs`；
 * 两者共用同一份实现，但**确认失败**这条路径在真实机器上无法稳定构造
 * （SIGSTOP 对同用户进程总能生效），所以只能在模块接缝上用注入的探测函数覆盖。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { parsePsGroupStates } from '../editor/proc-inspect.mjs';
import { createRenderPause } from '../editor/render-pause.mjs';

/** 固定时钟：时间戳是否是「真的现在」不影响判定，只关心是否被记录。 */
const NOW = '2026-11-28T03:04:05.000Z';

const task = (overrides = {}) => ({ status: 'running', paused: false, ...overrides });
const run = (pgid = 4242) => ({ pgid });

/**
 * 组装注入依赖：`inspections` 按调用顺序给出探测结果（最后一个可重复使用）。
 * 用真实 setTimeout 的 sleep，但把确认超时压到几十毫秒，让失败路径 2–3 次轮询就结束。
 */
function harness({ inspections, signals: signalResults = [] } = {}) {
  const signals = [];
  const sleeps = [];
  let index = 0;
  const deps = {
    signalGroupFn: (pgid, signal) => {
      signals.push({ pgid, signal });
      return signalResults.shift() ?? { ok: true, alreadyGone: false };
    },
    inspectGroupStatesFn: () => {
      const item = inspections[Math.min(index, inspections.length - 1)];
      index += 1;
      return item;
    },
    sleepFn: (ms) => {
      sleeps.push(ms);
      return new Promise((resolve) => { setTimeout(resolve, 0); });
    },
    nowFn: () => NOW,
    confirmTimeoutMs: 40,
    confirmIntervalMs: 5,
  };
  return { deps, signals, sleeps };
}

const stopped = [ { pid: 1, state: 'stop' }, { pid: 2, state: 'stop' } ];
const sleeping = [ { pid: 1, state: 'sleep' }, { pid: 2, state: 'sleep' } ];

test('parsePsGroupStates：按 pgid 过滤，取 pid 与状态首字母，僵尸与不可中断睡眠各自归类', () => {
  const parsed = parsePsGroupStates(
    '  123 4242 S+\n  456 4242 T\n  789 4242 R\n  101 4242 Z\n  202 4242 D\n  303 4242 U\n  999 1111 R\n\n坏行\n',
    4242,
  );

  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.members, [
    { pid: 123, state: 'sleep' },
    { pid: 456, state: 'stop' },
    { pid: 789, state: 'run' },
    { pid: 101, state: 'zombie' },
    { pid: 202, state: 'sleep' },
    { pid: 303, state: 'sleep' },
  ]);
});

test('parsePsGroupStates：空输出表示组已消失，不是解析失败', () => {
  assert.deepEqual(parsePsGroupStates('', 4242), { ok: true, members: [] });
});

test('暂停：SIGSTOP 后确认全组停止才改状态并记录 pausedAt', async () => {
  const { deps, signals } = harness({
    inspections: [
      { ok: true, members: sleeping },
      { ok: true, members: stopped },
    ],
  });
  const control = createRenderPause(deps);
  const current = task();

  const result = await control.pause(current, run());

  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.equal(current.paused, true);
  assert.equal(current.pausedAt, NOW);
  assert.deepEqual(signals, [{ pgid: 4242, signal: 'SIGSTOP' }]);
});

test('暂停：确认失败不改状态、回滚 SIGCONT，返回可诊断的 500', async () => {
  // 组里始终有一个成员停在 sleep：不能谎报已暂停。
  const { deps, signals } = harness({
    inspections: [{ ok: true, members: [{ pid: 1, state: 'stop' }, { pid: 2, state: 'sleep' }] }],
  });
  const control = createRenderPause(deps);
  const current = task();

  const result = await control.pause(current, run());

  assert.equal(result.ok, false);
  assert.equal(result.status, 500);
  assert.equal(current.paused, false);
  assert.equal(current.pausedAt, undefined);
  assert.match(result.errors.join('；'), /未进入停止态/);
  assert.deepEqual(
    signals.map((item) => item.signal),
    ['SIGSTOP', 'SIGCONT'],
    '确认失败应尽量回滚，避免留下「状态未暂停但进程停住」的局面',
  );
});

test('暂停：已在暂停中再调，只回当前快照，不重复投递信号', async () => {
  const { deps, signals } = harness({ inspections: [{ ok: true, members: stopped }] });
  const control = createRenderPause(deps);
  const current = task({ paused: true, pausedAt: '2026-11-28T03:00:00.000Z' });

  const result = await control.pause(current, run());

  assert.equal(result.status, 200);
  assert.equal(current.pausedAt, '2026-11-28T03:00:00.000Z');
  assert.deepEqual(signals, []);
});

test('暂停：并发两次只投递一次 SIGSTOP，第二个请求读到已暂停快照', async () => {
  const { deps, signals } = harness({
    inspections: [
      { ok: true, members: sleeping },
      { ok: true, members: stopped },
    ],
  });
  const control = createRenderPause(deps);
  const current = task();
  // 与真实服务一致：同一个任务共用同一个进程组句柄，串行队列挂在句柄上。
  const handle = run();

  const [first, second] = await Promise.all([
    control.pause(current, handle),
    control.pause(current, handle),
  ]);

  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(signals.filter((item) => item.signal === 'SIGSTOP').length, 1);
  assert.equal(current.pausedAt, NOW);
});

test('恢复：SIGCONT 后确认回到运行态才清 paused 并记录 resumedAt', async () => {
  const { deps, signals } = harness({
    inspections: [
      { ok: true, members: [{ pid: 1, state: 'stop' }, { pid: 2, state: 'stop' }] },
      { ok: true, members: [{ pid: 1, state: 'run' }, { pid: 2, state: 'sleep' }] },
    ],
  });
  const control = createRenderPause(deps);
  const current = task({ paused: true, pausedAt: '2026-11-28T03:00:00.000Z' });

  const result = await control.resume(current, run());

  assert.equal(result.status, 200);
  assert.equal(current.paused, false);
  assert.equal(current.resumedAt, NOW);
  assert.equal(current.pausedAt, '2026-11-28T03:00:00.000Z');
  assert.deepEqual(signals, [{ pgid: 4242, signal: 'SIGCONT' }]);
});

test('恢复：未暂停时调 resume 只回快照，不投递信号', async () => {
  const { deps, signals } = harness({ inspections: [{ ok: true, members: sleeping }] });
  const control = createRenderPause(deps);
  const current = task();

  const result = await control.resume(current, run());

  assert.equal(result.status, 200);
  assert.equal(current.resumedAt, undefined);
  assert.deepEqual(signals, []);
});

test('恢复：确认失败保持暂停态并给出原因，不谎报已恢复', async () => {
  const { deps, signals } = harness({
    inspections: [{ ok: true, members: [{ pid: 1, state: 'stop' }] }],
  });
  const control = createRenderPause(deps);
  const current = task({ paused: true, pausedAt: '2026-11-28T03:00:00.000Z' });

  const result = await control.resume(current, run());

  assert.equal(result.ok, false);
  assert.equal(result.status, 500);
  assert.equal(current.paused, true);
  assert.equal(current.resumedAt, undefined);
  assert.match(result.errors.join('；'), /仍未恢复运行/);
  assert.deepEqual(signals.map((item) => item.signal), ['SIGCONT']);
});

test('暂停 / 恢复：没有任务或任务非运行态时只回 200 快照，不碰进程组', async () => {
  const { deps, signals } = harness({ inspections: [{ ok: true, members: stopped }] });
  const control = createRenderPause(deps);

  for (const current of [null, task({ status: 'success' }), task({ cancelRequestedAt: NOW })]) {
    const paused = await control.pause(current, run());
    const resumed = await control.resume(current, run());
    assert.equal(paused.status, 200);
    assert.equal(resumed.status, 200);
  }
  assert.deepEqual(signals, []);
});

test('暂停：拿不到进程组句柄时给 500，绝不投递信号', async () => {
  const { deps, signals } = harness({ inspections: [{ ok: true, members: stopped }] });
  const control = createRenderPause(deps);
  const current = task();

  for (const invalid of [null, run(0), { pgid: 'x' }]) {
    const result = await control.pause(current, invalid);
    assert.equal(result.ok, false);
    assert.equal(result.status, 500);
    assert.match(result.errors.join('；'), /进程组/);
  }
  assert.equal(current.paused, false);
  assert.deepEqual(signals, []);
});

test('暂停中取消：先 SIGCONT 再交回取消流程，任务立刻不再是暂停态', async () => {
  const { deps, signals } = harness({
    inspections: [{ ok: true, members: [{ pid: 1, state: 'run' }] }],
  });
  const control = createRenderPause(deps);
  const current = task({ paused: true, pausedAt: '2026-11-28T03:00:00.000Z' });

  const release = await control.releaseForCancel({ pgid: 4242, task: current });

  assert.equal(release.resumed, true);
  assert.equal(current.paused, false);
  assert.deepEqual(signals, [{ pgid: 4242, signal: 'SIGCONT' }]);
});

test('暂停中取消：未暂停的任务不做多余投递', async () => {
  const { deps, signals } = harness({ inspections: [{ ok: true, members: sleeping }] });
  const control = createRenderPause(deps);

  const release = await control.releaseForCancel({ pgid: 4242, task: task() });

  assert.equal(release.resumed, false);
  assert.deepEqual(signals, []);
});

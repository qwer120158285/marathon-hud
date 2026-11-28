# 服务异常退出兜底 Spike 归档

对应 issue #32「服务异常退出兜底方案定案与实测」。本目录保存**决策所依据的可复现脚本与原始结果**，供复核者在任意机器上重跑。

- 验证日期：2026-11-28
- 环境：macOS 12.7.6（Darwin 21.6.0），Node v22.23.4，FFmpeg 4.4.1-tessus，Python 3.13.12
- 范围：服务进程被 `SIGKILL` 后，`editor/serve.mjs` 同形 spawn 出来的 CLI 与 FFmpeg 进程组是否终止、临时产物是否遗留、服务重启后能否按落盘记录识别并清理。
- **不覆盖**：`SIGTERM` 友好退出、Windows、崩溃 dump、暂停（见 `tests/spikes/pause/`）、取消语义（票 06）。
- 产品代码未被本次验证修改；`cli/`、`editor/`、`shared/` 一行未改。

## 目录内容

| 文件 | 说明 |
| --- | --- |
| `run-spike.mjs` | 编排：对每个候选跑一遍「启服务 → 等 CLI+FFmpeg → `kill -9` 服务 → 8 s 存活观测 → 重启服务对账 → 终态核对」，写出 `expected/results.json` |
| `service.mjs` | 极简服务原型，照 `editor/serve.mjs` 的 `launchRender` 形态 spawn 真实 CLI（`detached: true`），落盘监管记录、启动时先对账 |
| `watchdog.mjs` | 候选 A 原型：经 `NODE_OPTIONS=--import` 注入 CLI，轮询父进程存活，父死则杀自己所在进程组 |
| `supervisor.mjs` | 候选 B 原型：独立 supervisor 进程（自成进程组），服务死了就杀 CLI 进程组、删临时文件、回写记录 |
| `reconcile.mjs` | 候选 C 原型，也是 A/B 的收尾环节：启动对账（身份核对 → 杀组 → 确认消失 → 删临时文件） |
| `record.mjs` | 落盘记录的读写与临时文件命名规则 |
| `procs.mjs` | `kill(-pgid, 0)` 存活探测 + `procstate.py` 快照 + PGID 复用防护 |
| `procstate.py` | 沙箱禁用 `ps` 时用 macOS `libproc` 枚举 PGID 全员的 pid / ppid / 状态 / 命令名 / 启动时刻 |
| `expected/results.json` | 2026-11-28 当次运行的原始结果（含逐 100 ms 存活采样、检查点快照、对账动作） |

`expected/results.json` 内含当次绝对路径 `/tmp/service-exit-spike-2026-11-28T05-45-43-303Z`，重跑后路径不同属正常；比对关键字段，不要逐字节 diff。

## 素材与哈希

视频素材不入库（`assets/` 不在 git 里），用 `SPIKE_ASSETS` 指向任意含 `run.mp4` 的目录。

| 文件 | 字节 | SHA-256 |
| --- | --- | --- |
| `assets/run.mp4`（1080×1920，30 fps，12.000 s，360 帧） | 4 665 374 | `6e2fe94e8548dabf7a9b9edbe0db7752ae271a8b921af27237c6dedac394bb22` |
| `activity_662602587.tcx`（仓库内跟踪文件） | — | `71fc53bec9095249b5117d63d46916003290e950cd0469402400b9c00b76618e` |

配置由 `tests/fixtures/project.valid.json` 派生：`--preset douyin-portrait`、30 fps、12 s → 360 帧，`alignmentOffsetMs = 0`。单次渲染实测约 20 s，足够撑满 8 s 观测窗。

## 复现步骤

在仓库根目录（含 `node_modules`）：

```sh
SPIKE_ASSETS=/path/to/assets node tests/spikes/service-exit/run-spike.mjs
# 结果：$SPIKE_WORK/results.json 与 $SPIKE_WORK/summary.json（默认 /tmp/service-exit-spike-<时间戳>）
# 需要刷新归档件时再加 SPIKE_WRITE_EXPECTED=1，否则不会覆盖 tests/spikes/service-exit/expected/results.json
# 只跑某几个场景：SPIKE_ONLY=A-ppid-watch,B-supervisor …
# 自定义目录/观测窗：SPIKE_WORK=/tmp/xxx SPIKE_OBSERVE_MS=8000
```

脚本会为每个场景建独立工作目录（`project.json` + `out/`），全部运行数据在 `SPIKE_WORK`（默认 `/tmp/service-exit-spike-<时间戳>`），仓库里只留这次 JSON。

## 关键运行参数

| 项 | 值 |
| --- | --- |
| 服务形态 | `spawn(node, cli/render.mjs, { detached: true, cwd: <repo> })`，与 `editor/serve.mjs` 同形，仅多 `detached`（票 06 落地要求） |
| 触发时机 | CLI 与 FFmpeg **同时存活**后立即 `SIGKILL` 服务进程 |
| 观测窗 | 8 s，每 100 ms 采样一次 `kill(-pgid, 0)`；0.5 / 1 / 2 / 4 s 用 libproc 取成员快照 |
| 对账时机 | 观测结束后重启服务（只做启动对账、不启动新渲染） |
| 临时文件 | `out/<runId>.partial-<写出的服务 pid>.mp4`（同目录同文件系统） |
| 记录位置 | `out/.render-state/runs/<runId>.json` |

## 原始结果摘要

| 场景 | kill 时组成员 | 组消失耗时 | 8 s 后组存活 | 记录 phase（kill 后） | 重启对账后 | 终态：组 / 临时文件 / 成片 |
| --- | --- | --- | --- | --- | --- | --- |
| A 父子存活监视（CLI 内） | node + ffmpeg（2） | 203 ms | 否 | `running`（看门狗自杀，来不及回写） | `reconciled`，删临时文件 | 无 / 无 / 无 |
| B 独立 supervisor | node + ffmpeg（2） | 303 ms | 否 | `aborted` | 直接跳过（已终态） | 无 / 无 / 无 |
| C 仅重启对账 | node + ffmpeg（2） | 8 s 内未消失 | **是**（4 s 检查点仍有 2 个成员） | `running` | `reconciled`，杀组 + 删临时文件 | 无 / 无 / 无 |
| 对照：不杀服务 | node + ffmpeg（2） | — | — | `finished`（原子 rename 成功） | 跳过（已终态） | 无 / 无 / 有（5 302 300 B） |

补充观测：

- 三种候选都满足「记录里的 `pgid` == 观测到的 CLI pid，组内全员 pgid 一致」（`recordCheck.pgidMatchesCliPid / cliPidInGroup / allMembersSamePgid` 均为 `true`）。- C 在 8 s 观测窗内临时文件从 0 长到 2 359 344 B，说明 CLI/FFmpeg 仍在正常出帧——只是没有人在看它们了。
- A 的看门狗在对照场景 `armed: true, fired: false`，正常渲染仍以退出码 0 结束、成片原子替换成功，未引入误杀。
- B 的 supervisor 从服务死亡到整组消失共 303 ms（含 200 ms 轮询周期；它自己记录的 `clearedAfterMs` 是 103 ms）；A 为 203 ms。
  supervisor 报告里的 `detectedAfterMs: 837` 是「supervisor 启动到服务死亡」的间隔，不是检测延迟。

## 顺带发现（影响票 04/05）

临时文件若命名为 `out.mp4.partial-<pid>`（无 `.mp4` 结尾），FFmpeg 会报
`Unable to find a suitable output format` 并退出码 1——FFmpeg 靠扩展名猜封装格式。
因此临时文件必须是 `<目标名去扩展名>.partial-<pid><原扩展名>`，或在参数里显式给 `-f`。
本 spike 采用前者；`record.mjs` 的 `tempNameMatchesTarget` 即该规则的守卫。

## 复核要点

1. `expected/results.json` → `scenarios[].beforeKill.members` 应有 2 条（node + ffmpeg），`scenarios[].recordCheck` 三项全 `true`。
2. A/B 的 `observation.groupClearedAfterMs` 在 200–500 ms 量级；C 为 `null` 且 `groupAliveAtWindowEnd: true`。
3. C 的 `afterRestartReconcile.report.actions[0]` 应含 `kill.ok: true`、`clearedAfterMs`、`temp.removed: true`。
4. 所有场景 `final.groupAlive: false`、`final.tempExists: false`；对照场景 `final.targetExists: true`。
5. 重跑后若 FFmpeg / Node 升级，保留新旧结果对比即可；结论（重启对账只能收拾残局，不能阻止孤儿进程）不随版本变化。

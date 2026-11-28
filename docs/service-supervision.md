# 服务异常退出监管口径（落盘记录、进程组、重启对账）

> 决策记录见 `docs/adr/0008-service-exit-supervision.md`；实测数据、脚本与原始结果见
> `tests/spikes/service-exit/`（2026-11-28 通过）。
>
> 本文是**产品实现口径**，票 05（任务状态/取消）、票 06（取消与输出保护）必须照此落地；
> 本文不改变任何现有产品行为。

## 1. 问题与结论

服务进程（`editor/serve.mjs`）被 `SIGKILL` 或崩溃时，`process.on('exit')`、`uncaughtException`
之类钩子**不会执行**；CLI 与它启动的 FFmpeg 会被 launchd 收养继续跑，临时成片继续长，
服务重启后内存里的任务状态已清空，没人知道还有谁在写文件。

结论（已实测，8 s 观测窗，3 组对照）：

| 层 | 做法 | 解决什么 | 实测 |
| --- | --- | --- | --- |
| 进程内兜底 | CLI 自监视父进程存活，父死立即 `SIGKILL` 自己所在进程组 | 服务活着时不可能；服务一死，≤ 一个轮询周期内整组消失 | 203 ms 整组消失 |
| 重启对账 | 服务启动时扫落盘记录，身份核对后杀残留组、删本次临时文件 | 进程组已死但临时文件还在；或看门狗没来得及跑 | 8 s 后仍在跑的孤儿组，对账后 101 ms 内清空、临时文件删除 |
| 备选（不采用） | 每个任务再启一个独立 supervisor 进程 | 不依赖 CLI 内代码 | 303 ms，但多一个常驻进程与其自身生命周期问题 |

**不依赖 Node 退出钩子**：上述两层都在「进程被杀」这一事实之外独立工作。

## 2. 进程形态（前置条件）

渲染进程树固定为：

```
service (node editor/serve.mjs)
  └─ CLI (node cli/render.mjs)   ← detached: true，自己被 setsid，pid == pgid == 进程组 id
       └─ FFmpeg (ffmpeg …)      ← 不 detached，继承 CLI 的进程组
```

- 必须 `spawn(..., { detached: true, shell: false })`，否则 CLI 与 FFmpeg 落在服务自己的进程组里，
  「按组终止」会连服务一起杀。
- 启动后由服务核对 `child.pid === pgid`（detached 下恒成立）；不成立则立刻报错、不启动渲染。
- CLI 侧自监视必须**先自证自己是组长**再按组杀：`process.kill(-process.pid, 0)` 成功当且仅当存在
  `pgid === 本进程 pid` 的进程组，而进程组 id 就是组长 pid、pid 唯一——所以成功即代表本进程是组长。
  失败则只写诊断、绝不按 `-pid` 投递信号。
- FFmpeg 的 `abort()`（`cli/ffmpeg.mjs`）保持「杀单个子进程」不变；整组终止由上面两层负责。

## 3. 落盘监管记录

### 3.1 位置与命名

```
out/.render-state/runs/<runId>.json
```

- `out/` 已在 `.gitignore`，与成片、临时文件同文件系统，重启对账只扫这一个目录。
- 一任务一文件，文件名用 `runId`（服务生成的唯一 id），不按 pid 命名（pid 会复用）。
- 写入用「临时文件 + `rename`」原子替换，服务在写记录时被杀也不会留下半截 JSON。

### 3.2 字段

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `version` | number | 记录格式版本，当前 `1`；不认识就跳过并留诊断 |
| `runId` | string | 任务唯一 id，与文件名一致 |
| `phase` | string | `running` / `finished` / `failed` / `aborted` / `reconciled` / `cleanup-failed` |
| `servicePid` | number | 启动本次渲染的服务进程 |
| `serviceStartedAt` | ISO 8601 | 服务进程启动时刻（用于判断记录是否属于「已死的上一代服务」） |
| `startedAt` | ISO 8601 | CLI 启动时刻；对账时的身份核对基准 |
| `cliPid` | number | CLI pid（= 组长 pid） |
| `pgid` | number | 进程组 id，必须等于 `cliPid` |
| `commandMatch` | string | 对账时组长命令行必须包含的字符串（服务写入 CLI 的绝对路径） |
| `projectPath` / `preset` | string | 本次渲染的输入，仅用于诊断展示 |
| `targetPath` | string | 目标成片绝对路径 |
| `tempPath` | string | 本次临时成片绝对路径（同目录、同名加后缀） |
| `exit` / `finishedAt` | object / ISO | CLI 正常收尾时写入 |
| `cancel` / `canceledAt` | object / ISO | 取消时写入：信号顺序、是否强制 SIGKILL、整组消失耗时 |
| `cleanup` | object | 临时产物清理结果（删除成功 / 失败原因与路径） |
| `reconcile` | object | 对账动作与证据（见 §5.3），只由对账写入 |

写入时机：spawn CLI **之后、把输出路径交给 FFmpeg 之前**（顺序：先拿 pid → 写记录 → 渲染继续）；
CLI 结束、成片校验与 `rename` 完成后改成 `finished` 或 `failed`。记录里不写「进度」这类高频字段。

### 3.3 临时文件命名

```
<目标名去扩展名>.partial-<负责写出的 pid><原扩展名>      例：final.partial-51234.mp4
```

- **必须保留 `.mp4` 扩展名**：FFmpeg 靠扩展名猜封装容器，`final.mp4.partial-123` 会直接报
  `Unable to find a suitable output format` 并退出码 1（spike 第一轮实测踩到）。
  若坚持 `target + '.partial-<pid>'` 的形态，则必须在 FFmpeg 参数里显式给 `-f mp4`。
- 清理只认「与记录里 `targetPath` 同名 + `.partial-` + 原扩展名」这一个文件，不按通配符擦目录。

## 4. 信号顺序

| 场景 | 顺序 | 说明 |
| --- | --- | --- |
| 正常完成 | CLI 退出码 0 → 输出检查（存在、非空、ffprobe 规格）→ 报告生成 → `rename` → 记录 `finished` | 已有成片在新成片成功前不被覆盖 |
| 用户取消（票 06） | `SIGTERM` 整组 → 等 ≤ 3 s → `SIGKILL` 整组 → 再等 ≤ 2 s → 确认 `kill(-pgid,0)` 失败 → 删本次临时文件 → 记录 `aborted` / 任务 `canceled` | 与 §5 共用同一套「确认消失才删文件」；清理失败或组杀不掉 → 记录 `cleanup-failed`、任务 `failure`，保留现场 |
| 服务被 `SIGKILL`（异常退出） | CLI 轮询发现父进程消失 → 先落看门狗诊断 → `SIGKILL` `-pgid`（不 graceful：服务已死，没人能落报告） | 记录会停在 `running`，由重启对账收尾 |
| 服务重启 | 启动对账（§5）→ 再接受新任务 | 对账必须在 `POST /api/render` 能成功之前完成 |

写入时机（票 06 落地）：服务 `spawn(..., { detached: true })` 拿到 `pid` 后**同步**写记录并 `rename`，再给 CLI 的 `--supervised` 启动信号（stdin 一行）；CLI 收到信号才开始校验与渲染，因此「记录先于第一帧」是硬保证，服务在放行前死掉时 CLI 读到 EOF 自行退出。

服务端自身**不注册** `process.on('exit')` 作为兜底；可以有日志类钩子，但正确性不得依赖它。

## 5. 启动对账算法

服务进程启动、开始监听 HTTP 之前执行一次（同步或 await 完成）：

1. 列 `out/.render-state/runs/*.json`；不是合法 JSON 的记录跳过并在日志里写明文件名与错误。
2. `phase` 已是 `finished` / `failed` / `aborted` / `reconciled` / `cleanup-failed` → 跳过（不再代表有进程在跑；`cleanup-failed` 是「已查清、等人工」的结论，重复对账只会擦掉现场）。
3. `servicePid` 仍存活，或等于当前服务 pid → 跳过（那是另一个仍在运行的服务实例的记录）。
4. 进程组已不存在（`kill(-pgid, 0)` 抛 `ESRCH`）：不必杀进程，直接进入第 6 步删临时文件。
5. 进程组仍存在：先做**身份核对**，全部通过才 `SIGKILL` `-pgid`：
   - 组内存在 `pid === pgid` 的组长；
   - 组长启动时刻与记录 `startedAt` 相差 ≤ 3 s（`ps -o lstart= -p <pid>`；取不到时退回 macOS libproc）；
   - 组长命令行包含记录里的 `commandMatch`（服务写入 CLI 的绝对路径，防御性二次确认）；
   - 任一项不通过 → 判为 pid/pgid 复用，**不动这组进程**，记录写 `cleanup-failed` 并保留现场。
   杀完轮询 `kill(-pgid, 0)` 直到失败，最多 5 s。
6. 组确认消失后才删 `tempPath`（同时满足 §3.3 命名规则）；删失败也写进记录，不影响其余流程。
7. 记录改成 `reconciled`，附 `reconciledAt` 与 `reconcile` 证据：`groupAliveBefore`、成员快照
   （pid / 命令名 / 状态）、身份核对结果、`clearedAfterMs`、临时文件删除结果。
8. 组没清掉 → 记录 `cleanup-failed`，保留临时文件与**完整现场**（成员快照、错误码），
   日志明确写「遗留渲染进程未能终止，需人工处理」；绝不谎报清理成功，也不删临时文件
   （它可能还在被写）。

记录保留：`reconciled` / `finished` 的记录可以按时间保留最近 N 条（建议 50）后清理；
`cleanup-failed` 一律保留，直到人工确认。实现（票 06）：每次对账结束时回收最旧的已收尾记录、
只保留最近 50 条；`cleanup-failed`、`running`、解析不了的记录都不在回收范围。

### 5.1 什么算成功

- 服务被 `SIGKILL` 后 **≤ 1 s** 内 `kill(-pgid, 0)` 全部失败（实测 203 ms；预算 = 轮询 200 ms + 进程退出）；
- 重启对账结束时：组不存在、本次临时文件不存在、目标成片未被创建/覆盖；
- 记录能定位到本次任务（`pgid` + `startedAt` + `tempPath`），且与观测到的 CLI/FFmpeg 一致；
- 清理失败必须是显式的 `cleanup-failed` + 现场证据，不能是静默成功。

## 6. 与取消（票 06）共用

- 记录、临时文件命名、身份核对、`kill(-pgid, 0)` 确认消失、删除守卫，**同一套实现**。
- 取消只多做两件事：先 `SIGTERM`（给 CLI 落取消状态的机会）、把任务落成 `canceled`（记录 `aborted`）。
- 异常退出路径直接用 `SIGKILL`：服务已死，没有谁能写报告，快速止损优先。
- 票 06 的「取消后清理失败不谎报」与本文 §5 第 8 步是同一原则。

## 7. 已知边界

- 机器休眠 / 换用户会话不在验证范围；看门狗依赖 `process.ppid` 变化与 `kill(ppid, 0)`，在 launchd
  重新收养时立即生效。
- `pgid` 复用防护依赖 `ps`（正常用户会话可用）。沙箱 / 受限环境取不到启动时刻时，
  按 §5 第 5 步退化为「不杀、标记 `cleanup-failed`」，宁可留一个可诊断的孤儿，也不误杀无关进程。
  票 06 的实现（`editor/proc-inspect.mjs`）在 `ps` 被策略拒绝时退回 `python3` + macOS
  libproc / `kern.procargs2`（取 pid / pgid / 启动时刻 / 完整 argv）；两条都不可用才退化。
- 实现位置（票 06）：记录读写 `editor/render-runs.mjs`、进程组探测与身份核对
  `editor/proc-inspect.mjs`、启动对账 `editor/render-reconcile.mjs`、CLI 侧
  `cli/supervision.mjs`（`--supervised` 启动信号 + 看门狗）。
- Windows 未验证；若将来支持，`detached` 与信号语义需另行定案。

# 产品形态暂停验证报告（#37，决策门槛）

- **结论：产品形态门槛通过。** 在真实链路 `editor/serve.mjs → detached CLI → FFmpeg` 下，服务端自己落盘的
  PGID 正确，整组 `SIGSTOP` / `SIGCONT` 能让渲染真正停住并原样继续；进度停 10 s 期间服务端不判失败、不改状态；
  三次暂停恢复后的成片与不暂停对照**整文件同 SHA-256**。**可以进入暂停实现（票 08）**，协作式暂停不需要。
- 验证日期：2026-11-28；环境：macOS，Node v22.23.4，FFmpeg 4.4.1-tessus，Python 3.13.12。
- 本票**不交付产品代码**：`cli/`、`editor/`、`core/` 零改动。驱动器、进程组探测与原始结果归档在
  `tests/spikes/pause-product/`，复现命令见该目录 README 与本文第 9 节。
- 前提：当前产品**还没有暂停接口与暂停状态字段**（本轮只有 `POST /api/render`、`GET /api/render`、
  `POST /api/render/cancel`）。本报告验证的是「实现暂停所依赖的产品层前提」，接口层状态机仍需在票 08
  按第 8 节的口径验收；判定表里如实标注为「未验证」，不当作已通过。

## 1. 验证对象与形态

```
driver（本进程）
  └─ 进程内 startEditorServer({ root: <临时工作区> })  ← 真实 HTTP 监听，servicePid 91828
       └─ POST /api/render → spawn(cli/render.mjs --progress --supervised, detached: true)
            ├─ CLI 进程（组长，pid === pgid = 91898）
            └─ FFmpeg（ppid = 91898，pgid = 91898）
```

- 暂停 / 恢复直接对 `out/.render-state/runs/<runId>.json` 里的 `pgid` 发 `process.kill(-pgid, 'SIGSTOP' | 'SIGCONT')`；
  **不猜 pid、不读服务端内部变量**，这与票 08 接口将来要用的定位方式一致。
- 服务端状态只通过 `GET /api/render` 观察（暂停中每 500 ms 一次）；进程组全貌用 macOS libproc
  （`procstate.py`，沙箱禁用 `ps` 时的退路）枚举，避免只看组长。
- 服务进程 `servicePid` 不在 CLI 的进程组里（组枚举只有 node 与 ffmpeg，没有服务 pid），所以暂停渲染不会挂住 HTTP 服务——
  10 s 暂停期间 20 次 `GET /api/render` 全部正常返回，就是这一点的直接证据。

## 2. 素材与配置

| 项 | 值 |
| --- | --- |
| 素材 | `testsrc2` 生成，10.000 s，1080×1920，30 fps（画面随时间变化，逐帧比对才有意义） |
| 素材 SHA-256 | `f7d5d4dafabccf4fd9726a0f68e285cdd15827fc5f5fe44b6065d2a8bcc18140` |
| TCX | `activity_662602587.tcx` 副本，SHA-256 `71fc53bec9095249b5117d63d46916003290e950cd0469402400b9c00b76618e` |
| 预设 / 输出 | `douyin-portrait`，1080×1920，30 fps，`totalFrames = 10 × 30 = 300` |
| 对照渲染 A | 不暂停，`control.mp4`（runId `run-2026-11-28T07-08-31-044Z-rzty9a`） |
| 验证渲染 B | 第 100 / 150 / 250 帧附近暂停 5 s / 0.5 s / 10 s，`paused.mp4`（runId `run-2026-11-28T07-08-48-776Z-hyniv7`） |

两次运行使用各自独立的临时工作区（同一份生成参数，素材哈希相同），避免成片与 run 记录互相覆盖。

## 3. 服务端保存的 PGID

| 事实来源 | 值（对照 A / 验证 B） |
| --- | --- |
| `POST /api/render` 202 的 `task.pgid` | 91702 / 91898 |
| run 记录 `cliPid` | 91702 / 91898 |
| run 记录 `pgid` | 91702 / 91898 |
| run 记录 `servicePid` | 91644 / 91828（≠ pgid，服务不在渲染组内） |
| 组内成员（渲染中实测） | `node` pid 91702/91898（组长）、`ffmpeg` pid 91752/91948（ppid、pgid 都等于组长） |

结论：服务端保存的 `pgid === cliPid`，FFmpeg 与 CLI 同组；`task.pgid` 与落盘记录一致，
对 `-pgid` 发信号确实只命中「CLI + FFmpeg」，不会波及服务进程。

## 4. 三次暂停 / 恢复实测

信号在 `GET /api/render` 观察到帧号达到目标后发出；`SIGSTOP` 连发两次、`SIGCONT` 也连发两次（幂等）。
「冻结基线」取进程组确认 `STOP` 之后的快照，而不是发信号前那一帧（避免把信号投递延迟误判成暂停期间推进）。

| # | 目标帧 | 冻结帧（percent） | 暂停时长 | 暂停中采样 | `GET` 的 status / stage | 组内状态（STOP 时 / 恢复后） | 临时文件字节（始→末） | 恢复后样本帧 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 100 | 102（34%） | 5 s | 10 次 | 全 `running` / `rendering` | `node:STOP`+`ffmpeg:STOP` / 全 `RUN` | 1310768 → 1310768 | 126 |
| 2 | 150 | 153（51%） | 0.5 s | 1 次 | `running` / `rendering` | 同上 | 2621488 → 2621488 | 182 |
| 3 | 250 | 252（84%） | **10 s** | 20 次 | 全 `running` / `rendering` | 同上 | 5767216 → 5767216 | 278 |

- 三次暂停中 `during[*].frame` 的唯一值分别是 102 / 153 / 252，与冻结基线完全一致：**帧号零前进**。
- 每次暂停的第 1 条与第 2 条 `SIGSTOP` 都返回 `{ok:true}`，组内两成员均保持 `STOP`，采样帧号不变：
  重复信号不产生额外影响。`SIGCONT` 同理（两次 `{ok:true}`，随后组内全员 `RUN`、帧号继续前进）。
- 临时文件大小在每次暂停期间完全不变（辅助观测，未单独作为通过依据）。
- `GET` 的 `percent` 在暂停期间保持 34 / 51 / 84，不前进、不补 100；恢复后单调递增到 100。

## 5. 暂停期间不被误判失败

- 10 s 内 `GET` 看到的帧号与百分比完全不变（CLI 与 FFmpeg 都被挂起，不可能产生新事件）：任务 `status` 始终 `running`、`stage` 始终 `rendering`，没有 `error`，
  `finishedAt` 未出现；恢复后继续渲染并以 `exitCode 0` 成功落定（`progress.frame = 299`、`percent = 100`）。
- 机制上服务端没有任何基于「多久没有新帧」的计时器：`task.status` 只在 CLI 进程 `close` 时由
  `settle()`（`editor/serve.mjs:790-826`）或取消流程 `finishCancel()` 改变；进度模块
  `editor/render-progress.mjs` 是纯函数，不读时间。因此「进度停滞」不会被解释成失败，也不会触发超时。
- 需要说明：`task.pgid` 之外的「暂停状态」字段目前不存在，所以「状态只在信号确认成功后改变」这一条
  **无法在本轮端到端验证**（见判定表第 3 项），只能确认不存在会让暂停误失败的旁路。

## 6. 恢复后的帧序列与成片比对

- 三次恢复后的首个采样帧分别为 126 / 182 / 278，均大于冻结帧（102 / 153 / 252），无回退；
  期间 `percent` 单调。最终 `progress.frame = 299`、`totalFrames = 300`、`percent = 100`、`stage = finalizing`、`exitCode = 0`。
  产品面只提供「当前帧号」快照，逐帧事件的连续性无法从 HTTP 观察；下面的整片一致性与第 3 节组长形态共同保证
  没有跳帧 / 重复（若跳帧或重复，成片不可能与对照逐字节相同）。
- 成片规格：两份均 10.000000 s、300 帧、1080×1920、h264/yuv420p、30/1、8 980 189 字节；
  **整文件 SHA-256 相同**：`2fefef7b1cee5862a2b36f1c40d986206486edd7c9ba87b0e9b05da3f2ed7ea0`。
- 抽第 0/99/100/101/149/150/151/249/250/251/299 帧（含每次暂停点前后）按 ADR-0001 口径比较：
  差异像素比例 **0**（全图、关键区域均为 0），单通道最大偏差 **0**，全部低于全图 ≤1% / 关键区域 ≤0.2% 门槛。
- 最终文本报告除工作区路径与输出文件名外逐字相同（归一化后 `reportsEqualAfterNormalize = true`）。

## 7. 逐项判定

| 验收项（#37） | 结果 | 依据 |
| --- | --- | --- |
| 服务端保存的 PGID 正确 | **通过** | `task.pgid === record.pgid === record.cliPid`；FFmpeg 的 ppid / pgid 都等于组长 |
| 暂停与恢复对同一进程组操作 | **通过** | 三次暂停均对记录里的 `-pgid` 发信号；组内 node 与 ffmpeg 同时 `STOP` / `RUN` |
| 多标签重复操作幂等 | **部分通过** | 重复 `SIGSTOP` / `SIGCONT` 在 OS 层不改变组状态与帧号；但产品还没有暂停接口，HTTP 层的并发 / 重复请求幂等无法端到端验证，须由票 08 实现并验收 |
| 服务端状态只在信号确认成功后改变 | **未验证（无实现）** | 当前没有暂停状态字段与接口；本轮只能确认不存在「进度停滞即失败」的旁路 |
| 暂停期间进度停止不被误判为失败 | **通过** | 10 s 零进度事件期间 `status=running`、`stage=rendering`，恢复后成功完成 |
| 恢复后从原位置继续、帧号不回退不跳号 | **通过** | 三次恢复后帧号均大于冻结帧；成片与对照逐字节相同（见下条） |
| 成片与不暂停对照在帧数、时长、规格、关键画面一致 | **通过** | 同 SHA-256；300 帧 / 10 s / 1080×1920；11 帧采样零差异 |
| 协作式暂停回退验证 | **不需要** | 进程组方案已达标，未触发 Q31 回退 |

**结论：产品形态下「进程组整体挂起」成立，暂停实现的前提风险已排除；本轮应当提供暂停（票 08），不需要协作式方案。**
上面两项「未验证」是接口尚未实现造成的空白，不是失败证据；它们必须在票 08 的接口验收里补齐，不能沿用到产品。

## 8. 给票 08 的实现要求（来自本次实测）

1. 定位进程组只读 run 记录（或 `task.pgid`），不要另起一套 pid 映射；服务进程不在组内，暂停不会挂住 HTTP。
2. 顺序：发 `SIGSTOP(-pgid)` → **确认组内全员 `STOP`**（用 `editor/proc-inspect.mjs` 的取状态退路，
   不要只靠 `kill(-pgid, 0)`，STOP 的进程同样「存活」）→ 才把 `paused` 置真并回 200。
   恢复对称：`SIGCONT` → 确认全员 `RUN` → 才清 `paused`。超时 / 确认失败不改状态，返回可诊断错误。
3. 幂等：`paused` 已为目标值时只回当前快照，不重复投递信号；多标签靠服务端单例状态收敛。
4. 暂停中取消：**先 `SIGCONT` 再 `SIGTERM`**。对已 `STOP` 的进程，`SIGTERM` 会挂起到恢复才处理，
   否则现有取消流程必然白等 3 s 后升级 `SIGKILL`，丢掉 CLI 优雅清理临时文件的机会。
5. 暂停中服务被 `SIGKILL`：CLI 的父进程看门狗也在组内被停，无法及时自尽；这类现场要依靠启动对账
   （`SIGKILL` 对 `STOP` 进程有效）收尾，记录保持 `running` 直到对账处理——请在文档里写明这一点。
6. 界面不自行推断（Q30 / Q38）：只有 `GET /api/render` 返回 `paused` 才显示暂停态；暂停状态只在服务端内存，
   服务重启即清空。

## 9. 复现

```sh
# 仓库根目录；两次运行必须用不同工作区
SPIKE_WORK=/tmp/mh-pause-product-control node tests/spikes/pause-product/run.mjs control
SPIKE_WORK=/tmp/mh-pause-product-paused  node tests/spikes/pause-product/run.mjs paused
node tests/spikes/pause-product/compare.mjs
```

单次渲染约 10 s，`paused` 模式额外含 5 s + 0.5 s + 10 s 暂停（整体约 30 s），比对约 5 s。
原始结果：`tests/spikes/pause-product/results/{control,paused,comparison}.json`；
`run.mjs` 会把工作区、素材哈希、202 快照、run 记录、每次暂停的 `GET` 采样与 libproc 组状态一并写入。

## 10. 边界与遗留风险

- 只测 macOS、30 fps、300 帧、1080×1920、无音频；≥10 s 的长暂停、系统睡眠 / 唤醒、暂停中拔电源未覆盖。
- 暂停接口、暂停状态机、界面与多标签并发行为都还没有实现，本报告不构成对它们的验收。
- 暂停期间若使用者手动 `SIGKILL` 服务，CLI/FFmpeg 会保持 `STOP` 直到对账；这是 ADR-0008 的兜底范围，
  本次未实测（不属于 #37 的判定项，但票 08 的异常路径测试应覆盖）。
- 抽帧比对的文字结构判据是为跨光栅器标定的；本次两端同 CLI、同字体、同输入且区域取自基准样本布局，
  该项只作参考，判定以像素比率和整文件哈希为准（理由写在 `compare.mjs` 注释里）。

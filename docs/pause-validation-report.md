# 暂停机制技术验证报告

- **结论：底层技术验证通过**。进程组整体 `SIGSTOP` / `SIGCONT` 方案在本次验证中满足全部通过标准。**这不等于产品暂停功能验收通过；产品实现尚未批准**，产品形态的进程管理与异常退出兜底须另行验收（见第 7 节）。
- 验证日期：2026-11-28；环境：macOS 12.7.6，Node v22.23.4，FFmpeg 4.4.1-tessus，Python 3.13.12。
- 本验证未修改任何产品代码；复现脚本、补丁、配置副本与原始结果已归档到 `tests/spikes/pause/`，素材哈希与复现步骤见 `tests/spikes/pause/README.md`。

## 1. 方法

- 从仓库复制 `cli/`、`shared/`、`data/`、`docs/schema/` 到 spike 目录，`node_modules` 用符号链接指向仓库；`project.json` 副本指向 30 s 短素材（从原视频流复制截取，保留旋转 -90°）。
- 为保证可观测性，只在 **spike 副本**的 `cli/frame-loop.mjs` 每帧写出一条进度事件；产品目录里的同一文件未改动。
- 驱动器以 `detached: true, shell: false` 启动 CLI，CLI 内启动的 FFmpeg 继承同一进程组；`process.kill(-pgid, 'SIGSTOP' | 'SIGCONT')` 对整个进程组发信号。
- 沙箱禁用 `ps`，因此用 `libproc`（`python3 procstate.py <pgid>`）枚举进程组内**全部成员**及其状态，不只看两个主进程。临时输出文件大小仅作辅助观测。

## 2. 执行参数

| 项 | 值 |
| --- | --- |
| 素材 | `/tmp/pause-spike-20261128/clip.mp4`，30.030 s，1920×1080，旋转 -90° |
| 预设 | `douyin-portrait`，30 fps，`totalFrames = round(30.03 × 30) = 901` |
| 对照渲染 A | `node drive.mjs`，`SPIKE_MODE=control SPIKE_OUT=control.mp4`，无暂停 |
| 验证渲染 B | `node drive.mjs`，`SPIKE_MODE=paused SPIKE_OUT=paused.mp4` |
| 暂停点 | 第 300 帧停 5 s；第 450 帧停 0.5 s；第 750 帧停 5 s（共 3 次） |
| 逐帧比对 | `node compare.mjs`，以 `select=eq(n,N)` 精确抽取第 0/150/299/300/301/449/450/451/749/750/751/899/900 帧，按 ADR-0001 口径比较 |

## 3. 实测数据

### 3.1 进程组状态（三次暂停均一致）

每次暂停期间，进程组 PGID 41414 的**全部 2 个成员**状态均为 `STOP`；每次恢复后均为 `RUN`：

| PID | PPID | PGID | 命令 | 暂停期间 | 恢复后 |
| --- | --- | --- | --- | --- | --- |
| 41414 | 41313 | 41414 | node | STOP | RUN |
| 41466 | 41414 | 41414 | ffmpeg | STOP | RUN |

### 3.2 进度与输出推进

| 项 | 对照 A | 验证 B |
| --- | --- | --- |
| 进度事件数 | 901 | 901 |
| 首 / 末帧 | 0 / 900 | 0 / 900 |
| 帧号缺口 / 重复 | 0 / 0 | 0 / 0 |
| 暂停期间新进度事件 | — | 3 次均为 0 |
| 暂停期间临时文件字节增长 | — | 3 次均为 0（辅助观测） |
| 退出码 | 0 | 0 |

### 3.3 成片元数据

| 项 | 对照 A | 验证 B |
| --- | --- | --- |
| 时长 | 30.033333 s | 30.033333 s |
| 帧数 | 901 | 901 |
| 宽高 | 1080 × 1920 | 1080 × 1920 |
| 编码 / 像素格式 | h264 / yuv420p | h264 / yuv420p |
| 帧率 | 30/1 | 30/1 |
| 文件大小 | 166155293 B | 166155293 B |

### 3.4 关键画面逐帧比对

13 个采样帧（含各暂停点前后）的差异像素比例全部为 **0**，单通道最大偏差 **0**：即暂停恢复后的成片与对照渲染在这些帧上逐像素一致，优于 ADR-0001 的全图 ≤1% / 关键区域 ≤0.2% 门槛。

### 3.5 最终报告

两次文本报告除输出文件名（`control.mp4` / `paused.mp4`）外完全一致；归一化文件名后逐字相同。

## 4. 通过标准逐项判定

| 标准 | 结果 |
| --- | --- |
| 进程组全员同 PGID，暂停时全员 `STOP`、恢复后全员 `RUN` | 通过 |
| 暂停期间无新进度事件、无新帧处理与输出推进（文件大小仅辅助） | 通过 |
| 恢复后帧号连续、无跳帧 / 重复，最终帧数等于对照 | 通过 |
| 成片时长、帧数、编码规格与对照一致，退出码 0，报告完整 | 通过 |
| 同帧号合成 PNG 按 ADR-0001 容差一致 | 通过（实测零差异） |
| 至少 3 次暂停恢复全部通过且可复现 | 通过 |

## 5. 边界与未覆盖范围

- 本次只验证**进程组整体挂起**；协作式暂停未验证，按 Q31 仍不可默认认为安全。
- 本次未验证取消、清理失败、服务异常退出 / 重启后的孤儿进程与遗留临时产物，也未验证抽帧预览与真实进度协议；这些属于产品实现阶段的验收项（见 `docs/DECISIONS.md`）。
- 验证用 CLI 副本增加了进度事件输出；事件输出本身不改变帧循环、背压或 FFmpeg 调度行为，但结论只覆盖这一受测形态。
- 原始结果归档在 `tests/spikes/pause/expected/{control,paused,comparison}.json`；脚本、补丁、配置、素材哈希与完整复现命令见 `tests/spikes/pause/README.md`。

## 6. 复现材料与命令

完整归档在 `tests/spikes/pause/`：`drive.mjs`、`compare.mjs`、`procstate.py`、`frame-loop.patch`、`project.spike.json`、`expected/*.json`、`README.md`。视频素材由原始素材按 README 命令截取，不入库；两份输入的 SHA-256 记录在同一 README。

```sh
# 在仓库根目录，按 tests/spikes/pause/README.md 准备 SPIKE 目录并注入进度补丁
SPIKE=/tmp/pause-spike-repro
cd "$SPIKE"
SPIKE_DIR="$SPIKE" SPIKE_MODE=control SPIKE_OUT=control.mp4 SPIKE_TOTAL=901 node drive.mjs
SPIKE_DIR="$SPIKE" SPIKE_MODE=paused SPIKE_OUT=paused.mp4 SPIKE_TOTAL=901 \
  SPIKE_PAUSES='[{"at":0.333,"ms":5000},{"at":0.5,"ms":500},{"at":0.833,"ms":5000}]' node drive.mjs
SPIKE_DIR="$SPIKE" node compare.mjs
```

`expected/comparison.json` 的 `reportsEqual` 原始值为 `false`，原因是两次输出文件名不同；归一化文件名后报告逐字相同，复核命令见归档 README。

## 7. 与产品验收的边界

本 Spike 只验证 **`detached Node CLI → FFmpeg` 进程组**的挂起与恢复。产品形态多一层服务端：`editor/serve.mjs → detached CLI → FFmpeg`，因此以下各项**未被本验证覆盖**，属于产品实现阶段必须单独验收的内容：

- 服务端保存的 PGID 是否正确，暂停 / 恢复接口是否对同一个进程组操作；
- 多标签页重复暂停 / 恢复 / 取消是否幂等，服务端状态是否只在信号确认成功后改变；
- 暂停期间进度事件停止时，服务端不会误判任务失败；
- Node 服务被 `SIGKILL` 或无法执行退出钩子时，如何终止 CLI / FFmpeg 进程组、清理临时文件，并在重启后依据落盘记录识别遗留产物。不能依赖 `process.on('exit')` 作为唯一兜底。

协作式暂停未按 Q31 验证，不可默认认为安全；取消、抽帧预览与真实进度协议同样不在本次验证范围内。

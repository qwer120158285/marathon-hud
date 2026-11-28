# 产品形态暂停验证（#37）复现材料

本目录保存 `docs/pause-validation-product.md` 对应的**驱动器、进程组探测脚本、原始结果 JSON**。
它验证的是产品真实链路 `editor/serve.mjs → detached CLI → FFmpeg` 下的暂停可行性，
**不是产品暂停功能的实现**：本票不新增暂停接口，也不改 `cli/`、`editor/`、`core/`。

- 验证日期：2026-11-28
- 环境：macOS（本机），Node v22.23.4，FFmpeg 4.4.1-tessus，Python 3.13.12
- 形态：进程内 `startEditorServer({ root: <临时工作区> })` 起**真实 HTTP 服务**；服务按
  `POST /api/render` 以 `detached: true` 启动 `cli/render.mjs --progress --supervised` 并写出
  `out/.render-state/runs/<runId>.json`；暂停 / 恢复对**记录里的 pgid** 发 `SIGSTOP` / `SIGCONT`。
- 服务端状态只通过 `GET /api/render` 观察，不读服务端内部变量。

## 目录内容

| 文件 | 说明 |
| --- | --- |
| `run.mjs` | 起服务、`POST /api/render`、按帧号对进程组暂停 / 恢复、采样服务端与进程组状态、写 `results/<mode>.json` |
| `compare.mjs` | 两份成片的 ffprobe 元数据、整文件 SHA-256、`select=eq(n,N)` 精确抽帧 + ADR-0001 像素比率、报告归一化比对 |
| `procstate.py` | 沙箱禁用 `ps` 时用 macOS libproc 枚举 PGID 全部成员及状态 |
| `results/control.json` | 不暂停对照渲染的原始结果 |
| `results/paused.json` | 三次暂停（5 s / 0.5 s / 10 s）的原始结果 |
| `results/comparison.json` | 元数据、哈希、11 帧像素比对与报告比对结果 |

`results/*.json` 是 2026-11-28 当次运行的原始产物，内含当时的 `/tmp/mh-pause-product-*` 绝对路径；
重跑时路径不同属正常现象，应比对关键字段而不是逐字节 diff。

## 素材

素材不入库，由 `run.mjs` 用 ffmpeg 现场生成（`testsrc2` 画面随时间变化，逐帧比对才有意义）：

```sh
ffmpeg -hide_banner -loglevel error -y -f lavfi -i testsrc2=size=1080x1920:rate=30 \
  -t 10 -pix_fmt yuv420p -c:v libx264 -preset ultrafast source.mp4
```

| 文件 | SHA-256 |
| --- | --- |
| `source.mp4`（10 s，1080×1920，30 fps） | `f7d5d4dafabccf4fd9726a0f68e285cdd15827fc5f5fe44b6065d2a8bcc18140` |
| `activity.tcx`（仓库内 `activity_662602587.tcx` 副本） | `71fc53bec9095249b5117d63d46916003290e950cd0469402400b9c00b76618e` |

预设 `douyin-portrait`，30 fps，`totalFrames = 10 × 30 = 300`，1080×1920 输出。

## 复现步骤

在仓库根目录执行（两次运行必须用**不同的**工作目录，避免成片与 run 记录互相覆盖）：

```sh
SPIKE_WORK=/tmp/mh-pause-product-control node tests/spikes/pause-product/run.mjs control
SPIKE_WORK=/tmp/mh-pause-product-paused  node tests/spikes/pause-product/run.mjs paused
node tests/spikes/pause-product/compare.mjs
```

- `run.mjs` 会把工作区路径、素材/TCX 哈希、202 快照、run 记录、每次暂停前后与期间的
  `GET /api/render` 采样、进程组状态、临时文件大小写入 `results/<mode>.json`。
- `compare.mjs` 从 `results/*.json` 读出两份成片，抽第 0/99/100/101/149/150/151/249/250/251/299 帧比对；
  抽帧 PNG 写在成片旁的 `compare-frames/`，不入库。
- 单次渲染约 10 s；`paused` 模式额外含 5 s + 0.5 s + 10 s 暂停，整体约 30 s；比对约 5 s。

## 复核要点

1. `results/paused.json`：
   - `recordAtStart.pgid === recordAtStart.cliPid === pgidFrom202`，且 `groupDuringRendering.rows`
     里 `node` 的 pid 等于 pgid、`ffmpeg` 的 ppid 等于 pgid —— 服务端保存的标识正确；
   - `pauseRecords[*].stopSignals` / `resumeSignals` 均为两次 `{ok:true}`（重复信号幂等）；
   - `pauseRecords[*].stopped.group.rows[*].state` 全为 `STOP`，`resumed.group.rows[*].state` 全为 `RUN`；
   - `pauseRecords[*].during[*]` 的 `status` 全为 `running`、`stage` 全为 `rendering`、
     `frame` 与 `stoppedFrame` 相同、`tempSize` 不变；
   - `terminal` 为 `success`，`progress.frame = 299`，`percent = 100`。
2. `results/comparison.json`：`metadata.identicalFile === true`（整文件同 SHA-256），
   `maxFullRatio = maxCriticalRatio = maxChannelDiff = 0`，`allFramesPixelPassing === true`，
   `reportsEqualAfterNormalize === true`。
3. 文字结构判据：本验证两端是同一 CLI、同一字体、同一输入，且 `criticalRegionsFor()` 取的是基准样本布局，
   与本次临时工程不同，可能落空；因此它只作参考，判定用像素比率与整文件哈希（见 `compare.mjs` 注释）。

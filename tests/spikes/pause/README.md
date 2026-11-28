# 暂停机制技术验证 Spike 归档

本目录保存 `docs/pause-validation-report.md` 所对应的**原始脚本、补丁、配置与结果 JSON**，目的是让复核者无需依赖 `/tmp` 即可审阅或重跑实验。

- 验证日期：2026-11-28
- 环境：macOS 12.7.6，Node v22.23.4，FFmpeg 4.4.1-tessus，Python 3.13.12
- 范围：独立验证 `detached Node CLI → FFmpeg` 进程组的 `SIGSTOP` / `SIGCONT` 整体挂起；**不是产品暂停功能的验收**。
- 产品代码未被本次验证修改；`frame-loop.patch` 只作用于 spike 副本。

## 目录内容

| 文件 | 说明 |
| --- | --- |
| `drive.mjs` | 启动 CLI、采集进度事件与进程组状态、按帧号发送暂停/恢复信号、写出 `results/<mode>.json` |
| `compare.mjs` | ffprobe 元比对 + `select=eq(n,N)` 精确抽帧 + ADR-0001 口径像素比对 + 最终报告比对 |
| `procstate.py` | 沙箱禁用 `ps` 时，用 macOS `libproc` 枚举 PGID 全部成员及状态 |
| `frame-loop.patch` | 对 spike 副本 `cli/frame-loop.mjs` 注入逐帧 NDJSON 进度事件（产品代码不适用） |
| `project.spike.json` | spike 专用配置副本（短素材、TCX、30 fps、`douyin-portrait`） |
| `expected/control.json` | 不暂停对照渲染的原始结果 |
| `expected/paused.json` | 三次暂停恢复的原始结果 |
| `expected/comparison.json` | 元比对、13 帧像素比对与报告比对的原始结果 |

`expected/*.json` 是 2026-11-28 当次运行的原始产物，内含当时的绝对路径 `/tmp/pause-spike-20261128`。重跑时路径不同属正常现象，应比对关键字段而非逐字节 diff。

## 素材与哈希

**视频与 TCX 不入库**：视频约 110 MB，TCX 为未跟踪的个人运动记录；两者都只记录 SHA-256 与生成方式。

| 文件 | SHA-256 |
| --- | --- |
| `assets/DJI_20261124150353_0061_D.MP4`（原始素材） | `0491bc548664809529b15157b7d224174969b6ef01154065176d7306a7435e09` |
| `clip.mp4`（30 s 截取素材，可由命令重建） | `01ed43210e536e4bdb551756cfd5628160e9b6cd1dbc59a184f6ee7d4ead17db` |
| `activity_yangzhou.tcx`（本地未跟踪输入） | `64c66cc273e13cd1cea78aab234f1d6acb8d9a5955ee5ca051e2616ef610b30d` |

生成 30 s 素材：

```sh
ffmpeg -hide_banner -loglevel error -y \
  -i assets/DJI_20261124150353_0061_D.MP4 \
  -t 30 -map 0:v:0 -c copy -avoid_negative_ts make_zero \
  /tmp/pause-spike-repro/clip.mp4
shasum -a 256 /tmp/pause-spike-repro/clip.mp4   # 应等于上表
```

## 复现步骤

在仓库根目录执行，`SPIKE` 可换成任意临时目录：

```sh
SPIKE=/tmp/pause-spike-repro
mkdir -p "$SPIKE/out" "$SPIKE/results" "$SPIKE/docs"
cp -R cli shared data "$SPIKE/"
cp -R docs/schema "$SPIKE/docs/"
ln -sfn "$PWD/node_modules" "$SPIKE/node_modules"
cp tests/spikes/pause/{drive.mjs,compare.mjs,procstate.py} "$SPIKE/"
cp tests/spikes/pause/project.spike.json "$SPIKE/project.json"
cp activity_yangzhou.tcx "$SPIKE/"
cp tests/spikes/pause/frame-loop.patch "$SPIKE/"

cd "$SPIKE"
patch -p1 < frame-loop.patch           # 只给 spike 副本注入进度事件
SPIKE_DIR="$SPIKE" SPIKE_MODE=control SPIKE_OUT=control.mp4 SPIKE_TOTAL=901 node drive.mjs
SPIKE_DIR="$SPIKE" SPIKE_MODE=paused SPIKE_OUT=paused.mp4 SPIKE_TOTAL=901 \
  SPIKE_PAUSES='[{"at":0.333,"ms":5000},{"at":0.5,"ms":500},{"at":0.833,"ms":5000}]' node drive.mjs
SPIKE_DIR="$SPIKE" node compare.mjs
```

`drive.mjs` 通过 `--out` 覆盖 `output.path`，因此两次运行共用同一配置也不会互相覆盖。

归档脚本相对当时 `/tmp/pause-spike-20261128/` 里的原件只改了一处：把硬编码的 `SPIKE` 常量改为 `process.env.SPIKE_DIR || 脚本所在目录`，便于在任意目录复现；其余逻辑未变。

## 关键运行参数

| 项 | 值 |
| --- | --- |
| 预设 / 帧率 | `douyin-portrait` / 30 fps |
| 总帧数 | `round(30.03 × 30) = 901` |
| 暂停点 | 第 300 帧停 5 s；第 450 帧停 0.5 s；第 750 帧停 5 s |
| 抽帧比对 | 第 0/150/299/300/301/449/450/451/749/750/751/899/900 帧，共 13 张 |
| 进度事件 | `{"version":1,"type":"progress","frame":N,"totalFrames":901}`，由补丁写到 stdout |

## 复核要点

1. `expected/paused.json`：`eventCount=901`、`gaps=[]`、`duplicates=[]`、三次 `eventsDuringPause=0`、`pauseRecords[].stopText/stillText/resumeText` 显示 PGID 全员 `STOP`/`RUN`。
2. `expected/comparison.json`：13 帧差异像素比例全为 0、单通道最大偏差 0；成片时长 / 帧数 / 规格与对照一致。
3. `reportsEqual` 原始值为 `false` 是因为两次输出文件名不同（`control.mp4` / `paused.mp4`）进入了文本报告；归一化后逐字相同：

```sh
node -e "const c=require('./expected/comparison.json');const n=s=>JSON.stringify(s).replace(/control\.mp4/g,'OUTPUT.mp4').replace(/paused\.mp4/g,'OUTPUT.mp4');console.log(n(c.controlPlainLogs)===n(c.pausedPlainLogs))"  # true
```

4. 若 FFmpeg / Node 升级后重跑，保留新旧 `expected/` 结果对比即可；本验证只覆盖进程组整体挂起，不覆盖协作式暂停、取消、服务端异常退出与产品暂停接口。

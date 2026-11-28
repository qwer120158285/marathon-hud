# ADR-0012：进度快照通道（`--progress-file`）

- 状态：Accepted（2026-11-19 决策，2026-11-28 两条集成分支合并时归档为独立 ADR）
- 相关：ADR-0006 修订 2、ADR-0009（任务控制与 stdout 事件流）
- 来源：spec #19 ticket #24「CLI 可选 NDJSON 进度通道与成片完工校验」

## 背景

长素材编码期间只有「渲染中 / 成功 / 失败」三态，无法判断还要等多久、卡在 HUD 帧生成还是
FFmpeg 编码。ADR-0009 的 stdout 事件流服务产品内的任务控制面；但外部排障脚本（或另一个进程）
也需要一个**能轮询、能随时读到完整状态**的通道，而 stdout 一旦被管道消费就不能再分给第二个人。

## 决策

CLI 提供可选的 `--progress-file <path>`：写一行一条**完整快照**的 NDJSON 文件。

```json
{
  "type": "progress",
  "stage": "ffmpeg-encode",
  "hud": { "currentFrame": 1000, "totalFrames": 1000, "pct": 100 },
  "ffmpeg": { "processedTimeMs": 1200000, "totalTimeMs": 5405000, "pct": 22.2 },
  "overallPct": 45.54
}
```

- `stage` 只表示当前正在推进的阶段：`hud-frame` / `ffmpeg-encode` / `done`。
- 字段名自带单位：`hud.*` 为帧，`ffmpeg.*` 为毫秒；三个百分比在**每条**事件里都有效，
  未启动的阶段统一为 0。
- 总体进度 `P = 0.3·P_HUD + 0.7·P_FFmpeg`（FFmpeg 首次报告前退回帧比例），运行中钳制 0–99
  且按已发布值取最大，保证只前进不倒退。
- `done` / `100` 只在 FFmpeg 退出 0 且成片通过存在性、大小、ffprobe 可读、分辨率 / 帧率符合预设、
  时长偏差在容差内的检查后才写；失败不产生 `done`。
- FFmpeg 进度来自 `-progress pipe:1`，时间换算优先 `out_time_us`（微秒 / 1000）；
  `out_time_ms` 的字段名不可信，仅在缺失 `out_time_us` 时按同一口径回退。

### 文件生命周期

| 所有者 | 行为 |
| --- | --- |
| 使用者显式传入 `--progress-file <path>` | 打开即截断（不追加旧内容）；成功或失败后**保留**给使用者排障 |
| 编辑器服务创建的临时文件 | 每个任务独占 `out/` 下的临时目录，由服务按任务清理 |

父目录不存在时递归创建；路径不可创建 / 不可写时在**渲染启动前**报错并以退出码 2 失败。
不传该参数时完全不写文件，stdout 报告、stderr 提示与退出码逐字节不变。

## 与 ADR-0009 的关系

| | ADR-0009（`--progress`） | 本 ADR（`--progress-file`） |
| --- | --- | --- |
| 载体 | stdout 事件流 | 独立文件，可重复读 |
| 形状 | 增量事件（stage / progress / report） | 每条都是完整快照 |
| 消费者 | 编辑器服务（任务状态唯一事实来源） | 外部排障工具 |
| 阶段 | `preparing` / `rendering` / `finalizing` | `hud-frame` / `ffmpeg-encode` / `done` |

两者可以同时开启，互不影响。编辑器**只用** stdout 事件流：面板要的「阶段 + 真实百分比 +
取消 / 暂停」都以进程事件为准，不再为读文件引入第二条状态来源。

## 代价

CLI 多一条可选文件通道与一套快照合并逻辑；默认行为与既有脚本完全不变。
两套阶段名（`preparing|rendering|finalizing` 与 `hud-frame|ffmpeg-encode|done`）并存是本次合并
留下的已知冗余，若将来只保留一个通道，优先保留 ADR-0009 的事件流。

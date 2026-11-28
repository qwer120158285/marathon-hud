/**
 * 进程组探测与身份核对（#36 / ADR-0008、docs/service-supervision.md §2、§5）。
 *
 * 只做五件事：组还在不在、按组投递信号、等组消失、取组长身份（启动时刻 + 命令行）、
 * 取组内成员与运行状态（暂停 / 恢复的确认依据）。
 * 身份核对是对账与取消共用的**同一条**判据：pgid 会被复用，光看「pid 活着」会误杀无关进程。
 *
 * 取身份与取状态各有两条路：
 * 1. `ps`（正常用户会话，权威且完整）；
 * 2. 受限环境（沙箱禁用 setuid 的 `ps`）退回 `python3` + macOS libproc / sysctl，
 *    取 pid / pgid / 启动时刻 / 完整 argv / 内核状态。两条都拿不到就**不杀、不谎报暂停**，
 *    由调用方写 `cleanup-failed` 或返回可诊断错误。
 */
import { execFileSync } from 'node:child_process';

/** 进程组是否还有成员：`kill(-pgid, 0)` 只做存在性检查，不投递信号。 */
export function groupAlive(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    // EPERM：组还在，只是不属于当前用户；ESRCH 才是整组消失。
    return error.code === 'EPERM';
  }
}

/** 单个 pid 是否存活（用于跳过「另一个仍在运行的服务实例」的记录）。 */
export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/**
 * 按进程组投递信号。组已经不存在（ESRCH）不算失败——目标状态已经达成。
 * @param {number} pgid
 * @param {NodeJS.Signals} signal
 */
export function signalGroup(pgid, signal) {
  try {
    process.kill(-pgid, signal);
    return { ok: true, alreadyGone: false };
  } catch (error) {
    return {
      ok: error.code === 'ESRCH',
      alreadyGone: error.code === 'ESRCH',
      code: error.code,
      message: error.message,
    };
  }
}

export function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/**
 * 轮询等待进程组消失。
 * @returns {Promise<number|null>} 耗时毫秒；超时返回 null（调用方据此判定「没清掉」）
 */
export async function waitGroupGone(pgid, timeoutMs, intervalMs = 50) {
  const startedAt = Date.now();
  while (Date.now() - startedAt <= timeoutMs) {
    if (!groupAlive(pgid)) return Date.now() - startedAt;
    await sleep(intervalMs);
  }
  return null;
}

/**
 * 解析 `ps -o pid= -o pgid= -o lstart= -o command= -p <pid>` 的一行输出。
 *
 * 单独拆出来是因为沙箱里跑不了 `ps`，但这段解析必须被测到：`lstart` 固定是
 * 「星期 月 日 时:分:秒 年」五个字段，之后剩下的整行才是命令行（可能含空格）。
 *
 * @param {string} text
 * @returns {{ ok: true, pid: number, pgid: number, startedAt: string, commandLine: string }
 *          | { ok: false, reason: string }}
 */
export function parsePsLeaderOutput(text) {
  const line = String(text ?? '').split('\n').find((item) => item.trim() !== '');
  if (line === undefined) return { ok: false, reason: 'ps 没有输出该进程的信息' };

  const match = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+?)\s*$/
    .exec(line);
  if (match === null) return { ok: false, reason: `ps 输出格式不认识：${line}` };

  const startedMs = Date.parse(match[3]);
  if (!Number.isFinite(startedMs)) {
    return { ok: false, reason: `ps 的启动时刻无法解析：${match[3]}` };
  }
  return {
    ok: true,
    pid: Number(match[1]),
    pgid: Number(match[2]),
    startedAt: new Date(startedMs).toISOString(),
    commandLine: match[4],
    source: 'ps',
  };
}

/**
 * 受限环境的退路：macOS libproc（pgid / 启动时刻 / 命令名 / 可执行路径）+
 * `kern.procargs2`（完整 argv）。输出单行 JSON，与本模块的规范化结果同形。
 *
 * 与 `tests/spikes/service-exit/procstate.py` 同一套取数方式；沙箱里 `ps` 是 setuid 程序、
 * 被策略拒绝，这条退路是唯一能拿到「启动时刻 + 命令行」的途径。
 */
const PY_INSPECT = String.raw`
import ctypes, ctypes.util, datetime, json, sys

pid = int(sys.argv[1])
libproc = ctypes.CDLL(ctypes.util.find_library('proc'))
libproc.proc_pidinfo.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]
libproc.proc_pidinfo.restype = ctypes.c_int
libproc.proc_pidpath.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32]
libproc.proc_pidpath.restype = ctypes.c_int
libc = ctypes.CDLL(ctypes.util.find_library('c'))
libc.sysctl.argtypes = [ctypes.POINTER(ctypes.c_int), ctypes.c_uint, ctypes.c_void_p,
                        ctypes.POINTER(ctypes.c_size_t), ctypes.c_void_p, ctypes.c_size_t]
libc.sysctl.restype = ctypes.c_int

PROC_PIDTBSDINFO = 3
buf = ctypes.create_string_buffer(136)
written = libproc.proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, buf, len(buf))
if written <= 0:
    print(json.dumps({'ok': False, 'reason': 'proc_pidinfo 读不到该进程（已退出？）'}))
    sys.exit(0)
raw = buf.raw
pgid = int.from_bytes(raw[100:104], 'little')
command = raw[64:96].split(b'\0', 1)[0].decode('utf-8', 'replace')
start_sec = int.from_bytes(raw[120:128], 'little')
start_usec = int.from_bytes(raw[128:136], 'little')
started_at = None
if start_sec > 0:
    started_at = datetime.datetime.fromtimestamp(
        start_sec + start_usec / 1000000, datetime.timezone.utc
    ).isoformat(timespec='milliseconds')

path_buf = ctypes.create_string_buffer(4096)
path_len = libproc.proc_pidpath(pid, path_buf, len(path_buf))
exe_path = path_buf.value.decode('utf-8', 'replace') if path_len > 0 else None

# KERN_PROCARGS2 = 49：取完整 argv（ps command= 的同义信息）
argv = []
mib = (ctypes.c_int * 3)(1, 49, pid)
size = ctypes.c_size_t(0)
if libc.sysctl(mib, 3, None, ctypes.byref(size), None, 0) == 0 and size.value > 4:
    args_buf = ctypes.create_string_buffer(size.value)
    if libc.sysctl(mib, 3, args_buf, ctypes.byref(size), None, 0) == 0:
        data = args_buf.raw[:size.value]
        argc = int.from_bytes(data[0:4], 'little')
        cursor = data.find(b'\0', 4) + 1
        while cursor < len(data) and data[cursor] == 0:
            cursor += 1
        for _ in range(max(0, argc)):
            end = data.find(b'\0', cursor)
            if end < 0:
                break
            argv.append(data[cursor:end].decode('utf-8', 'replace'))
            cursor = end + 1

print(json.dumps({'ok': True, 'pid': pid, 'pgid': pgid, 'startedAt': started_at,
                  'command': command, 'argv': argv, 'exePath': exe_path}, ensure_ascii=False))
`;

let psUsable = null;

/** `ps` 是否可执行：被策略拒绝（EPERM/ENOENT）后不再重试，省得每个任务都撞一次墙。 */
function canUsePs() {
  if (psUsable !== null) return psUsable;
  try {
    execFileSync('ps', ['-p', String(process.pid), '-o', 'pid='], { encoding: 'utf8', timeout: 3000 });
    psUsable = true;
  } catch {
    psUsable = false;
  }
  return psUsable;
}

function inspectByPs(pid) {
  const text = execFileSync(
    'ps', ['-o', 'pid=', '-o', 'pgid=', '-o', 'lstart=', '-o', 'command=', '-p', String(pid)],
    { encoding: 'utf8', timeout: 5000 },
  );
  return parsePsLeaderOutput(text);
}

function inspectByLibproc(pid) {
  const text = execFileSync('python3', ['-c', PY_INSPECT, String(pid)], {
    encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024,
  });
  const parsed = JSON.parse(text);
  if (parsed?.ok !== true) {
    return { ok: false, reason: parsed?.reason ?? 'libproc 读不到该进程' };
  }
  const commandLine = Array.isArray(parsed.argv) && parsed.argv.length > 0
    ? parsed.argv.join(' ')
    : [parsed.command, parsed.exePath].filter(Boolean).join(' ');
  return {
    ok: true,
    pid: parsed.pid,
    pgid: parsed.pgid,
    startedAt: parsed.startedAt,
    commandLine,
    command: parsed.command,
    exePath: parsed.exePath,
    source: 'libproc',
  };
}

/**
 * 取组长（pid === pgid）的身份快照。
 *
 * @param {number} pgid
 * @returns {{ ok: true, pid: number, pgid: number, startedAt: string|null,
 *             commandLine: string, command?: string, exePath?: string, source: string }
 *          | { ok: false, reason: string }}
 */
export function inspectLeader(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 0) return { ok: false, reason: `pgid 非法：${pgid}` };
  return probeWithFallbacks({
    ps: () => inspectByPs(pgid),
    libproc: () => inspectByLibproc(pgid),
    label: '进程',
  });
}

/**
 * 「先 ps、不行再 macOS libproc」的唯一后备阶梯。
 *
 * 组长身份（`inspectLeader`）与进程组状态（`inspectGroupStates`）的探测内容不同，但顺序、
 * 错误收集与「两边都失败才报不可用」的口径必须一致——之前两处各写一遍，其中一处漏掉了
 * 「`ok:false` 也要继续往下一步走」的分支。这里统一：任一步 `ok:false` 记录下来继续下一步，
 * 全失败时把所有原因拼成一条可诊断的文案。
 *
 * @param {{ ps: () => { ok: boolean, reason?: string }, libproc: () => { ok: boolean, reason?: string },
 *           label: string }} probes
 */
function probeWithFallbacks({ ps, libproc, label }) {
  const reasons = [];

  if (canUsePs()) {
    try {
      const result = ps();
      if (result.ok) return result;
      reasons.push(`ps：${result.reason}`);
    } catch (error) {
      reasons.push(`ps：${error.message.split('\n')[0]}`);
    }
  } else {
    reasons.push('ps 不可用（受限环境）');
  }

  if (process.platform === 'darwin') {
    try {
      const result = libproc();
      if (result.ok) return result;
      reasons.push(`libproc：${result.reason}`);
    } catch (error) {
      reasons.push(`libproc：${error.message.split('\n')[0]}`);
    }
  }

  return { ok: false, reason: reasons.join('；') || `没有可用的${label}探测手段` };
}

/**
 * 解析 `ps -A -o pid=,pgid=,stat=` 的输出，只留目标进程组的成员。
 *
 * 单独拆出来是因为沙箱里 `ps` 不可用，但这段解析必须被测到：
 * `stat` 的首字母是内核状态（`R` 运行、`S`/`D`/`U`/`I` 睡眠、`T` 停止、`Z` 僵尸），
 * 后面可能还有 `+`、`s`、`N` 等修饰，暂停判定只看首字母。
 *
 * @param {string} text
 * @param {number} pgid 只保留这个进程组的成员
 * @returns {{ ok: true, members: { pid: number, state: string }[] }}
 */
export function parsePsGroupStates(text, pgid) {
  const members = [];
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    const match = /^(\d+)\s+(\d+)\s+(\S+)$/.exec(trimmed);
    if (match === null) continue;
    if (Number(match[2]) !== pgid) continue;
    members.push({ pid: Number(match[1]), state: normalizeProcessState(match[3]) });
  }
  return { ok: true, members };
}

/** 内核状态首字母 → 本项目统一的四类（其余归 unknown，判定按「未达成」处理）。 */
function normalizeProcessState(raw) {
  switch (String(raw ?? '').slice(0, 1).toUpperCase()) {
    case 'R': return 'run';
    case 'D':
    case 'U':
    case 'S':
    case 'I': return 'sleep';
    case 'T': return 'stop';
    case 'Z': return 'zombie';
    default: return 'unknown';
  }
}

/**
 * 受限环境的退路：遍历 libproc 的 pid 表，取每个进程的 pgid 与状态。
 *
 * 与 `tests/spikes/pause/procstate.py` 同一套取数方式（沙箱里 `ps` 是 setuid 程序、
 * 被策略拒绝）；`pbi_status` 就是 `ps` 的 `stat` 首字母对应的内核状态。
 */
const PY_GROUP_STATES = String.raw`
import ctypes, ctypes.util, json, sys

pgid = int(sys.argv[1])
lib = ctypes.CDLL(ctypes.util.find_library('proc'))
lib.proc_listallpids.argtypes = [ctypes.c_void_p, ctypes.c_int]
lib.proc_listallpids.restype = ctypes.c_int
lib.proc_pidinfo.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]
lib.proc_pidinfo.restype = ctypes.c_int

PROC_PIDTBSDINFO = 3
capacity = 4096
pids = (ctypes.c_int * capacity)()
count = lib.proc_listallpids(pids, capacity * ctypes.sizeof(ctypes.c_int))
buf = ctypes.create_string_buffer(136)
states = {1: 'idle', 2: 'run', 3: 'sleep', 4: 'stop', 5: 'zombie'}
members = []
for index in range(count):
    pid = pids[index]
    if pid <= 0:
        continue
    if lib.proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, buf, len(buf)) <= 0:
        continue
    raw = buf.raw
    if int.from_bytes(raw[100:104], 'little') != pgid:
        continue
    members.append({'pid': pid, 'state': states.get(int.from_bytes(raw[4:8], 'little'), 'unknown')})
print(json.dumps({'ok': True, 'members': members}, ensure_ascii=False))
`;

function groupStatesByPs(pgid) {
  const text = execFileSync('ps', ['-A', '-o', 'pid=,pgid=,stat='], {
    encoding: 'utf8', timeout: 5000, maxBuffer: 4 * 1024 * 1024,
  });
  return parsePsGroupStates(text, pgid);
}

function groupStatesByLibproc(pgid) {
  const text = execFileSync('python3', ['-c', PY_GROUP_STATES, String(pgid)], {
    encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024,
  });
  const parsed = JSON.parse(text);
  if (parsed?.ok !== true || !Array.isArray(parsed.members)) {
    return { ok: false, reason: 'libproc 没有返回进程组状态' };
  }
  return {
    ok: true,
    members: parsed.members.map((item) => ({ pid: Number(item.pid), state: String(item.state) })),
  };
}

/**
 * 取进程组当前成员及状态（暂停 / 恢复的确认依据）。
 *
 * 不用 `kill(-pgid, 0)`：被 `SIGSTOP` 的进程同样「存活」，只看存活无法区分
 * 运行与停止。组不存在时返回空 `members`（不是失败）——调用方据此区分
 * 「组已经结束」与「探测手段不可用」。
 *
 * @param {number} pgid
 * @returns {{ ok: true, members: { pid: number, state: string }[], source: string }
 *          | { ok: false, reason: string }}
 */
export function inspectGroupStates(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 0) return { ok: false, reason: `pgid 非法：${pgid}` };
  // 两种来源都标注 source，供调用方在诊断里区分「ps 读到」还是「libproc 读到」。
  return probeWithFallbacks({
    ps: () => ({ ...groupStatesByPs(pgid), source: 'ps' }),
    libproc: () => ({ ...groupStatesByLibproc(pgid), source: 'libproc' }),
    label: '进程状态',
  });
}

/**
 * 身份核对：组长 pid 存活 + 启动时刻一致（±3 s）+ 命令行包含记录里的标识，三重通过才算同一组。
 *
 * 任一项不通过都判为「pgid 复用或证据不足」，调用方必须**不动这组进程**。
 *
 * @param {{ ok: boolean, pid?: number, pgid?: number, startedAt?: string, commandLine?: string }} leader
 * @param {{ pgid: number, startedAt: string, commandMatch?: string }} record
 * @param {number} [toleranceMs]
 */
export function verifyLeaderIdentity(leader, record, toleranceMs = 3000) {
  if (!leader?.ok) return { ok: false, reason: `取不到组长身份：${leader?.reason ?? '未知原因'}` };
  if (leader.pid !== record.pgid || leader.pgid !== record.pgid) {
    return {
      ok: false,
      reason: `组长 pid/pgid（${leader.pid}/${leader.pgid}）与记录（${record.pgid}）不一致，判定为进程组已被复用`,
    };
  }

  const recorded = Date.parse(record.startedAt);
  const observed = Date.parse(leader.startedAt ?? '');
  if (!Number.isFinite(recorded) || !Number.isFinite(observed)) {
    return { ok: false, reason: '启动时刻缺失或无法解析，拒绝按猜测清理' };
  }
  const deltaMs = Math.abs(observed - recorded);
  if (deltaMs > toleranceMs) {
    return {
      ok: false,
      reason: `组长启动时刻与记录相差 ${deltaMs} ms（容差 ${toleranceMs} ms），判定为进程组已被复用`,
    };
  }

  const needle = typeof record.commandMatch === 'string' ? record.commandMatch.trim() : '';
  if (needle === '') {
    return { ok: false, reason: '记录没有可用于核对命令行的标识，拒绝清理' };
  }
  if (!String(leader.commandLine ?? '').includes(needle)) {
    return {
      ok: false,
      reason: `组长命令行与记录不符（期望包含 ${JSON.stringify(needle)}，实际 ${JSON.stringify(leader.commandLine)}）`,
    };
  }

  return { ok: true, deltaMs, commandLine: leader.commandLine, source: leader.source };
}

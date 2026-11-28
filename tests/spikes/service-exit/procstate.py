"""独立验证用：用 macOS libproc 枚举指定 PGID 的全部进程及状态（沙箱里 ps 被禁用）。

输出单行 JSON：pgid、成员数、每个成员的 pid / ppid / pgid / 状态 / 命令名 / 启动时刻。
启动时刻用于「PGID 复用」防护：对账时只有启动时刻与落盘记录吻合的进程组才允许被杀。
"""
import ctypes
import ctypes.util
import datetime
import json
import sys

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
target = int(sys.argv[1])
rows = []
for i in range(count):
    pid = pids[i]
    if pid <= 0:
        continue
    written = lib.proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, buf, len(buf))
    if written <= 0:
        continue
    raw = buf.raw
    status = int.from_bytes(raw[4:8], 'little')
    ppid = int.from_bytes(raw[16:20], 'little')
    pgid = int.from_bytes(raw[100:104], 'little')
    command = raw[64:96].split(b'\0', 1)[0].decode('utf-8', 'replace')
    start_sec = int.from_bytes(raw[120:128], 'little')
    start_usec = int.from_bytes(raw[128:136], 'little')
    if pgid != target:
        continue
    started_at = None
    if start_sec > 0:
        started_at = datetime.datetime.fromtimestamp(
            start_sec + start_usec / 1_000_000, datetime.timezone.utc
        ).isoformat(timespec='milliseconds')
    rows.append({
        'pid': pid, 'ppid': ppid, 'pgid': pgid, 'status': status,
        'command': command, 'startedAt': started_at,
    })

state = {1: 'IDLE', 2: 'RUN', 3: 'SLEEP', 4: 'STOP', 5: 'ZOMBIE'}
for row in rows:
    row['state'] = state.get(row['status'], 'UNKNOWN')
print(json.dumps({'pgid': target, 'count': len(rows), 'rows': rows}, ensure_ascii=False))

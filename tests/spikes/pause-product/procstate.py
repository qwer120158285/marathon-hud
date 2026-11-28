"""产品形态暂停验证用：用 libproc 查询指定 PGID 的全部进程及状态。

沙箱里 `ps` 可能被拒；这里只读 macOS libproc，不依赖 setuid 工具。
每行输出一个 JSON：`{"pgid": N, "count": N, "rows": [{pid, ppid, pgid, status, state, command}]}`。
"""

import ctypes
import ctypes.util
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
    if pgid == target:
        rows.append({'pid': pid, 'ppid': ppid, 'pgid': pgid, 'status': status, 'command': command})

state = {1: 'IDLE', 2: 'RUN', 3: 'SLEEP', 4: 'STOP', 5: 'ZOMBIE'}
for row in rows:
    row['state'] = state.get(row['status'], 'UNKNOWN')
print(json.dumps({'pgid': target, 'count': len(rows), 'rows': rows}, ensure_ascii=False))

/**
 * 本地假 FTP 服务：测试的外部依赖替身，只监听 127.0.0.1，断网可跑。
 *
 * 只实现 FTP 交付实际用到的命令：匿名 / 用户名密码登录、FEAT、被动模式、
 * MLSD / LIST 只读列目录、STOR 上传与 DELE。所有收到的数据都留在内存里，
 * 通过 commands / uploads / files 暴露给测试断言；不写任何日志。
 */
import { createServer } from 'node:net';

const normalizePath = (value) => {
  const raw = String(value ?? '').trim();
  if (raw === '' || raw === '/') return '/';
  const parts = raw.split('/').filter((part) => part !== '' && part !== '.');
  return `/${parts.join('/')}`;
};

const joinPath = (cwd, value) => (
  String(value ?? '').startsWith('/') ? normalizePath(value) : normalizePath(`${cwd}/${value ?? ''}`)
);

const parentPath = (value) => {
  const normalized = normalizePath(value);
  const index = normalized.lastIndexOf('/');
  return index <= 0 ? '/' : normalized.slice(0, index);
};

const addDirChain = (dirs, value) => {
  let current = normalizePath(value);
  while (true) {
    dirs.add(current);
    if (current === '/') return;
    const parent = parentPath(current);
    if (parent === current) return;
    current = parent;
  }
};

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * @param {import('node:test').TestContext} t
 * @param {{dirs?: string[], files?: Record<string, string | Buffer>,
 *          auth?: {user: string, password: string} | null,
 *          uploadDelayMs?: number, echoCredentialsInError?: boolean,
 *          deleteFailsFor?: string[]}} [options]
 */
export async function startFakeFtp(t, options = {}) {
  const {
    dirs: initialDirs = ['uploads'],
    files: initialFiles = {},
    auth = null,
    uploadDelayMs = 0,
    // 模拟「行为不端的服务器」：把密码原样回显在 530 错误里，验证客户端会遮蔽。
    echoCredentialsInError = false,
    deleteFailsFor = [],
  } = options;

  const dirs = new Set(['/']);
  for (const dir of initialDirs) addDirChain(dirs, dir);
  const files = new Map();
  for (const [name, content] of Object.entries(initialFiles)) {
    files.set(normalizePath(name), Buffer.from(content));
  }

  /** PASS 的值只记在这里给断言用，绝不进 commands（commands 模拟服务端日志）。 */
  const commands = [];
  const uploads = [];
  const logins = [];
  const sockets = new Set();
  /** 人为让某些路径的 DELE 失败，用来走取消失败的分支。 */
  const deleteFailures = new Set(deleteFailsFor.map(normalizePath));

  const server = createServer((socket) => {
    sockets.add(socket);
    let cwd = '/';
    let buffer = '';
    let user = null;
    let password = null;
    let dataServer = null;
    let dataReady = null;
    let queue = Promise.resolve();
    /** 控制连接提前断开 = 客户端中止了传输：STOR 留下的半成品不再补写完成标记。 */
    let controlClosed = false;

    socket.write('220 fake-ftp ready\r\n');
    socket.on('close', () => { controlClosed = true; sockets.delete(socket); });
    socket.on('error', () => { controlClosed = true; sockets.delete(socket); });
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let index = buffer.indexOf('\r\n');
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        queue = queue.then(() => handleLine(line)).catch(() => {});
        index = buffer.indexOf('\r\n');
      }
    });

    const listenData = async () => {
      const candidate = createServer((dataSocket) => {
        sockets.add(dataSocket);
        dataSocket.on('close', () => sockets.delete(dataSocket));
      });
      await new Promise((resolve, reject) => {
        candidate.once('error', reject);
        candidate.listen(0, '127.0.0.1', resolve);
      });
      dataServer = candidate;
      dataReady = new Promise((resolve) => candidate.once('connection', resolve));
      return candidate.address().port;
    };

    const withData = async (run) => {
      if (dataServer === null || dataReady === null) {
        socket.write('425 Use PASV or EPSV first\r\n');
        return;
      }
      const dataSocket = await dataReady;
      const candidate = dataServer;
      dataServer = null;
      dataReady = null;
      candidate.close();
      await run(dataSocket);
    };

    const listing = (dir) => {
      const lines = [];
      for (const name of dirs) {
        if (name === '/' || parentPath(name) !== dir) continue;
        lines.push(`type=dir;modify=20260101000000; ${name.slice(dir === '/' ? 1 : dir.length + 1)}`);
      }
      for (const name of files.keys()) {
        if (parentPath(name) !== dir) continue;
        const leaf = name.slice(dir === '/' ? 1 : dir.length + 1);
        lines.push(`type=file;size=${files.get(name).length};modify=20260101000000; ${leaf}`);
      }
      return `${lines.join('\r\n')}\r\n`;
    };

    async function handleLine(line) {
      const [rawCommand, ...rest] = line.split(' ');
      const command = rawCommand.toUpperCase();
      const argument = rest.join(' ');
      commands.push(command === 'PASS' ? 'PASS ***' : line);

      switch (command) {
        case 'USER':
          user = argument;
          if (auth === null) {
            socket.write('230 anonymous access granted\r\n');
          } else if (user === auth.user) {
            socket.write('331 password required\r\n');
          } else {
            socket.write('530 login incorrect\r\n');
          }
          return;
        case 'PASS':
          password = argument;
          logins.push({ user, password });
          if (auth === null || password === auth.password) {
            socket.write('230 login successful\r\n');
          } else {
            const echoed = echoCredentialsInError
              ? ` for user ${user} password ${password}` : '';
            socket.write(`530 login incorrect${echoed}\r\n`);
          }
          return;
        case 'FEAT':
          socket.write('211-Features\r\n MLST type;size;modify;\r\n UTF8\r\n211 End\r\n');
          return;
        case 'EPSV': {
          const port = await listenData();
          socket.write(`229 Entering Extended Passive Mode (|||${port}|)\r\n`);
          return;
        }
        case 'PASV': {
          const port = await listenData();
          socket.write(`227 Entering Passive Mode (127,0,0,1,${port >> 8},${port & 255})\r\n`);
          return;
        }
        case 'PWD':
          socket.write(`257 "${cwd}" is current directory\r\n`);
          return;
        case 'CWD': {
          const target = joinPath(cwd, argument);
          if (!dirs.has(target)) {
            socket.write('550 directory not found\r\n');
            return;
          }
          cwd = target;
          socket.write('250 directory changed\r\n');
          return;
        }
        case 'CDUP':
          cwd = parentPath(cwd);
          socket.write('250 directory changed\r\n');
          return;
        case 'MLSD':
        case 'LIST': {
          const target = argument === '' ? cwd : joinPath(cwd, argument);
          if (!dirs.has(target)) {
            socket.write('550 directory not found\r\n');
            return;
          }
          await withData((dataSocket) => {
            socket.write('150 opening data connection\r\n');
            dataSocket.end(listing(target));
            socket.write('226 transfer complete\r\n');
          });
          return;
        }
        case 'STOR':
        case 'APPE': {
          const target = joinPath(cwd, argument);
          await withData(async (dataSocket) => {
            socket.write('150 opening data connection\r\n');
            const chunks = [];
            // 逐块落半成品：传输未完成时也能在假服务上观察到部分内容。
            files.set(target, Buffer.alloc(0));
            for await (const chunk of dataSocket) {
              chunks.push(chunk);
              files.set(target, Buffer.concat(chunks));
            }
            if (uploadDelayMs > 0) await sleep(uploadDelayMs);
            if (controlClosed) {
              // 客户端已断开：保留半成品、不记完成上传、不回 226。
              dataSocket.end();
              return;
            }
            const content = Buffer.concat(chunks);
            files.set(target, content);
            uploads.push({ path: target, bytes: content.length, content });
            socket.write('226 transfer complete\r\n');
            dataSocket.end();
          });
          return;
        }
        case 'DELE': {
          const target = joinPath(cwd, argument);
          if (deleteFailures.has(target)) {
            socket.write('550 delete failed\r\n');
            return;
          }
          if (!files.delete(target)) {
            socket.write('550 file not found\r\n');
            return;
          }
          socket.write('250 file deleted\r\n');
          return;
        }
        case 'SIZE': {
          const target = joinPath(cwd, argument);
          const content = files.get(target);
          if (content === undefined) {
            socket.write('550 file not found\r\n');
            return;
          }
          socket.write(`213 ${content.length}\r\n`);
          return;
        }
        case 'TYPE':
        case 'STRU':
        case 'OPTS':
        case 'NOOP':
          socket.write('200 ok\r\n');
          return;
        case 'QUIT':
          socket.write('221 bye\r\n');
          socket.end();
          return;
        default:
          socket.write('502 command not implemented\r\n');
      }
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const close = async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(() => resolve()));
  };
  t.after(close);

  return {
    host: '127.0.0.1',
    port: server.address().port,
    commands,
    uploads,
    logins,
    files,
    dirs,
    close,
  };
}

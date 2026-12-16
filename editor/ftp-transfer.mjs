/**
 * FTP 传送（#61 / #63 取消）：对 basic-ftp 的薄封装。
 *
 * 协议固定 FTP（不做 SFTP / FTPS），远程目录只读浏览：只用 MLSD / LIST 列举，
 * 从不发 MKD。连接参数由调用方临时持有，本模块不写盘、不记日志、不回显凭据。
 * 取消只中止在途传输并清理服务器端半成品，绝不碰本地成片。
 */
import path from 'node:path';
import { Client } from 'basic-ftp';

/** 取消成功：在途传输已中止、服务器端半成品已清理、本地成片未动。 */
export class TransferCanceledError extends Error {
  constructor(message = 'FTP 传送已取消') {
    super(message);
    this.name = 'TransferCanceledError';
  }
}

/** 取消请求已发出但半成品清理失败：不能对外谎报已取消。 */
export class TransferCancelFailedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TransferCancelFailedError';
  }
}

/**
 * FTP 错误可能带命令原文，甚至被行为不端的服务器把密码原样回显；统一遮蔽，
 * 避免把凭据带进响应、任务终态原因或日志。
 */
function readableError(error, password) {
  const raw = error instanceof Error ? error.message : String(error);
  let message = raw
    .replace(/(PASS\s+)\S+/gi, '$1***')
    .replace(/(password[=:]\s*)\S+/gi, '$1***');
  if (typeof password === 'string' && password !== '') {
    message = message.split(password).join('***');
  }
  return message;
}

/** 建连并登录；用户名为空即匿名。错误一律归一化，不暴露密码。 */
async function connect({ host, port, user, password }) {
  const client = new Client();
  try {
    await client.access({
      host,
      port,
      user: user === undefined || user === '' ? 'anonymous' : user,
      password: password === undefined || password === '' ? 'guest' : password,
      secure: false,
    });
    return client;
  } catch (error) {
    client.close();
    throw new Error(readableError(error, password));
  }
}

/**
 * 只读列出目标目录：返回当前目录、已有子目录与文件。
 * 只用 list()，绝不存在建目录分支；选择结果由调用方仅用于本次发送。
 */
export async function listRemoteDirectories({ host, port, user, password, remoteDir = '/' }) {
  const client = await connect({ host, port, user, password });
  try {
    if (remoteDir !== '' && remoteDir !== '/') await client.cd(remoteDir);
    const dir = await client.pwd();
    const entries = await client.list();
    return {
      dir,
      dirs: entries.filter((entry) => entry.isDirectory).map((entry) => entry.name).sort(),
      files: entries.filter((entry) => entry.isFile).map((entry) => entry.name).sort(),
    };
  } catch (error) {
    throw new Error(readableError(error, password));
  } finally {
    client.close();
  }
}

/**
 * 用新连接删掉服务器端半成品。没有半成品（取消发生在 STOR 前）视为清理完成；
 * 其余任何失败都抛给调用方，由调用方给出明确的取消失败错误。
 */
async function removeRemotePartial(target, remoteDir, remoteName) {
  const client = await connect(target);
  try {
    if (remoteDir !== '' && remoteDir !== '/') await client.cd(remoteDir);
    try {
      await client.size(remoteName);
    } catch {
      return; // 服务器上没有半成品：无需 DELE。
    }
    await client.remove(remoteName);
  } finally {
    client.close();
  }
}

/**
 * 上传成片到已有目录：同名由服务器直接覆盖（STOR），不建目录、不删本地。
 * 进度回调只给字节数，由调用方映射成任务快照；连接参数不在这里留存。
 *
 * `signal` 是调用方的 AbortSignal：触发时直接断开在途连接（basic-ftp 会让
 * uploadFrom 以异常结束），再用新连接 DELE 半成品。成功完成的上传不因随后
 * 到达的取消而回滚——与渲染取消「成功赢得竞态」的口径一致。
 */
export async function uploadFinalVideo(
  { host, port, user, password, remoteDir = '/', localPath },
  { onProgress, signal } = {},
) {
  const target = { host, port, user, password };
  const client = await connect(target);
  const remoteName = path.basename(localPath);
  let aborted = false;
  const onAbort = () => {
    aborted = true;
    client.close(); // 断开控制与数据连接，中止在途上传。
  };
  if (signal !== undefined && signal !== null) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    if (remoteDir !== '' && remoteDir !== '/') await client.cd(remoteDir);
    const dir = await client.pwd();
    if (typeof onProgress === 'function') {
      client.trackProgress((info) => {
        if (info.type === 'upload' && info.name === remoteName) onProgress(info.bytes);
      });
    }
    // 传本地路径而不是流：basic-ftp 会在传输后核对实际读出的字节数，避免静默截断。
    await client.uploadFrom(localPath, remoteName);
    return { dir, remoteName };
  } catch (error) {
    if (aborted) {
      try {
        await removeRemotePartial(target, remoteDir, remoteName);
      } catch (cleanupError) {
        throw new TransferCancelFailedError(
          `取消失败：服务器端半成品 ${remoteName} 删除失败：${readableError(cleanupError, password)}`,
        );
      }
      throw new TransferCanceledError('FTP 传送已取消，服务器端半成品已清理，本地成片未改动');
    }
    throw new Error(readableError(error, password));
  } finally {
    if (signal !== undefined && signal !== null) signal.removeEventListener('abort', onAbort);
    client.trackProgress();
    client.close();
  }
}

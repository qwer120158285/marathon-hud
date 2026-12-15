/**
 * FTP 传送（#61）：对 basic-ftp 的薄封装。
 *
 * 协议固定 FTP（不做 SFTP / FTPS），远程目录只读浏览：只用 MLSD / LIST 列举，
 * 从不发 MKD。连接参数由调用方临时持有，本模块不写盘、不记日志、不回显凭据。
 */
import path from 'node:path';
import { Client } from 'basic-ftp';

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
 * 上传成片到已有目录：同名由服务器直接覆盖（STOR），不建目录、不删本地。
 * 进度回调只给字节数，由调用方映射成任务快照；连接参数不在这里留存。
 */
export async function uploadFinalVideo(
  { host, port, user, password, remoteDir = '/', localPath },
  { onProgress } = {},
) {
  const client = await connect({ host, port, user, password });
  try {
    if (remoteDir !== '' && remoteDir !== '/') await client.cd(remoteDir);
    const dir = await client.pwd();
    const remoteName = path.basename(localPath);
    if (typeof onProgress === 'function') {
      client.trackProgress((info) => {
        if (info.type === 'upload' && info.name === remoteName) onProgress(info.bytes);
      });
    }
    // 传本地路径而不是流：basic-ftp 会在传输后核对实际读出的字节数，避免静默截断。
    await client.uploadFrom(localPath, remoteName);
    return { dir, remoteName };
  } catch (error) {
    throw new Error(readableError(error, password));
  } finally {
    client.trackProgress();
    client.close();
  }
}

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const cloudOrigin = 'https://marching-on.example.com';
const keychain = '/usr/bin/security';
const account = 'marchingon';
const service = 'com.marchingon.mcp';
const exec = promisify(execFile);

function sessionHeader(value) {
  const session = /^(marchingon_session=v1\.[A-Za-z0-9_.-]+)(?:;|$)/.exec(value ?? '');
  if (!session) throw new Error('未取得有效的托管平台终端会话，请更新钥匙串中的会话。');
  return session[1];
}

export async function readCloudSession() {
  try {
    const { stdout } = await exec(keychain, ['find-generic-password', '-a', account, '-s', service, '-w'], { timeout: 5000 });
    return sessionHeader(stdout.trim());
  } catch {
    throw new Error('无法读取 MarchingOn 的托管平台会话，请先把会话写入 macOS 钥匙串。');
  }
}

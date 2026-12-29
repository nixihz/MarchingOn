import { createServer } from 'node:net';

const mode = process.argv[2];
if (!['dev', 'start'].includes(mode) || process.argv.length !== 3) {
  console.error('用法：node tools/check-workbench-ports.mjs dev|start');
  process.exit(1);
}

const builderDemo = process.env.MARCHINGON_REHEARSAL === 'builder-tool-demo';
const apiPort = Number(process.env.MARCHINGON_PORT ?? (builderDemo ? '4141' : '4140'));
if (!Number.isInteger(apiPort) || apiPort < 1 || apiPort > 65535) {
  console.error('MARCHINGON_PORT 必须是 1–65535 的整数。');
  process.exit(1);
}
const providerPort = builderDemo ? 4147 : 4146;
const ports = mode === 'dev' ? [apiPort, providerPort, 5173] : [apiPort, providerPort];
if (new Set(ports).size !== ports.length) {
  console.error('工作台 API 端口不能与提供方或开发页面端口重叠。');
  process.exit(1);
}

async function checkPort(port) {
  const server = createServer();
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      server.close();
      reject(new Error(`端口 ${port} 检查超时，未启动工作台。`));
    }, 2000);
    server.once('error', error => {
      clearTimeout(timer);
      reject(new Error(error.code === 'EADDRINUSE'
        ? `127.0.0.1:${port} 已被占用，未启动第二个工作台。${builderDemo
          ? '请在原启动终端核实对应演练服务；task stop 可能同时停止本仓库的其他工作台，不应作为演练实例的单独停止入口。'
          : '可先运行 task stop 关闭本仓库工作台；若仍占用，请核实其他进程，勿按端口直接终止。'}`
        : `无法核对本机端口 ${port}（${error.code ?? 'unknown'}），未启动工作台。`));
    });
    server.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
      server.close(error => {
        clearTimeout(timer);
        if (error) reject(error); else resolve();
      });
    });
  });
}

// 原启动入口会先恢复数据库再监听端口，因此在进入它之前拒绝已知冲突。
try {
  for (const port of ports) await checkPort(port);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

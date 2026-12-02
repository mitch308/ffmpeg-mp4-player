// scripts/dev.mjs — 零构建开发编排（纯进程管理器）：
//   后端：tsx watch 源码直跑 src/bin.ts（固定 --port 21000，改动自动重启，生产 CLI 端口逻辑不受影响）
//   前端：vite dev server 子进程（vite.config.dev.ts，固定 :5273，CSS 真 HMR / TS 改动整页刷新，/api 代理到后端）
// 入口：http://localhost:5273/（demo 页）、/player.html、/audio.html
//
// 两个子进程的 stdin 都用本进程持有的 pipe（永不写入、永不关闭）：vite 会把 stdin EOF
// 当 SIGTERM 自杀（server.close 后无条件 process.exit，见其 setupSIGTERMListener），
// tsx watch 同样受宿主 stdin 关闭影响——宿主管道/CI 环境下 stdin 常是关闭的，必须隔离。
// 注意：childProcess 模式依赖 dist/child.cjs，属构建路径（npm run build && npm start），dev 不构建。
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BACKEND_PORT = 21000;

const say = (...args) => console.log('[dev]', ...args);

// tsx/vite CLI 经 createRequire 解析（Windows 下 spawn 不识别 npm 的 .cmd shim，直接用 node 跑其入口）
const requireFromRepo = createRequire(path.join(repoRoot, 'package.json'));
// CLI 路径一律 resolve 只取字符串路径：绝不能 require('tsx/cli')——那是 ESM CLI 模块，
// 加载即执行其顶层 CLI 解析（拿我们的 process.argv 当 tsx 参数，找不到脚本后 process.exit(0)），
// 会把整个 dev 编排进程静默带走
const tsxCli = requireFromRepo.resolve('tsx/cli');
// vite 的 exports 不暴露 bin 入口，经 package.json 定位包目录再拼相对路径
const viteCli = path.join(path.dirname(requireFromRepo.resolve('vite/package.json')), 'bin', 'vite.js');

let shuttingDown = false;
const children = [];

async function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  say(`停止（${reason}）…`);
  // 项目惯例：Windows 杀进程树必须 taskkill /T /F（见 AGENTS.md 踩坑记录）；进程已死则忽略报错。
  // 子进程各自也收得到控制台的 Ctrl+C（bin 走 server.stop() 清理 ffmpeg），这里兜底清孤儿。
  for (const child of children) {
    if (child.pid) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore'
      }).on('error', () => {});
    }
  }
  process.exit(0);
}

// spawnChild：stdin 用本进程持有的 pipe（保持打开，永不 EOF），stdout/stderr 直通本终端
function spawnChild(label, args, envExtra) {
  say(label, args.slice(1).join(' '));
  const child = spawn(process.execPath, args, {
    cwd: repoRoot,
    stdio: ['pipe', 'inherit', 'inherit'],
    windowsHide: true,
    env: { ...process.env, ...envExtra }
  });
  children.push(child);
  child.on('exit', (code) => {
    if (!shuttingDown) void shutdown(`${label.slice(1, -1)}进程退出（code=${code}）`);
  });
  return child;
}

// 后端：tsx watch 负责源码改动后重启 bin（SIGTERM → bin.ts 的 server.stop() 清理 ffmpeg）
spawnChild('[dev:后端]', [tsxCli, 'watch', 'src/bin.ts', '--port', String(BACKEND_PORT)]);
// 前端：vite dev server（vite.config.dev.ts：端口 5273、/api → 21000、publicDir=public/）；
// --configLoader bundle 走 esbuild 打包配置（.ts 相互 import 时 native loader 会告警）
spawnChild(
  '[dev:前端]',
  [viteCli, '--config', 'vite.config.dev.ts', '--configLoader', 'bundle'],
  { VITE_CONFIG_NATIVE_IGNORE_WARNING: 'true' }
);

say(`入口 http://localhost:5273/（demo） · /player.html · /audio.html · 后端 http://127.0.0.1:${BACKEND_PORT}`);

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

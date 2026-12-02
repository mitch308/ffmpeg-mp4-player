// vite.config.dev.ts — 开发专用 vite dev server 配置（配合 scripts/dev.mjs，也可独立 `npx vite -c vite.config.dev.ts`）：
// 复用前端构建配置（root=src/client，/player.html /audio.html 直接访问），
// publicDir 指到仓库根 public/ 使 demo 页（iframe 嵌 /player.html）在 dev 下同样可用；
// /api 全量代理到后端 dev 端口（scripts/dev.mjs 传 --port 21000，见 vite.config.bin.ts 的 CLI 参数）。
// 不含 build 段——dev 不构建，产物构建走 vite.config.client.ts（npm run build）。
import { defineConfig, mergeConfig } from 'vite';
import { fileURLToPath } from 'url';
import clientConfig from './vite.config.client';

export default mergeConfig(
  clientConfig,
  defineConfig({
    publicDir: fileURLToPath(new URL('./public', import.meta.url)),
    // mpa（player.html / audio.html / demo 页多入口），无 spa 兜底：拼错的路径老老实实 404
    appType: 'mpa',
    plugins: [
      {
        // vite 的 html fallback 只检查 root（src/client）下的 index.html，从不查 publicDir，
        // 裸 / 会 404；这里改写到 publicDir 的 demo 页
        name: 'dev-demo-index-rewrite',
        configureServer(server) {
          server.middlewares.use((req, _res, next) => {
            if (req.url === '/' || req.url.startsWith('/?')) req.url = '/index.html';
            next();
          });
        }
      }
    ],
    server: {
      // 与后端默认 host 一致显式绑 IPv4 回环：vite 默认 localhost 会按 DNS 序解析，
      // Windows 上常绑 ::1，导致 127.0.0.1 直连被拒
      host: '127.0.0.1',
      port: 5273,
      strictPort: true,
      proxy: {
        // 后端 8 条路由全部在 /api 下（含 fMP4 流端点），http-proxy 原样透传字节流
        '/api': { target: 'http://127.0.0.1:21000' }
      }
    }
  })
);

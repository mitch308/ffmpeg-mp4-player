// src/server.ts — express app 工厂：从旧 server.js 转换，不再自行 listen
import express, { Express } from 'express';
import path from 'path';
import { existsSync } from 'fs';
import { fileURLToPath } from 'url';
import {
  createSession,
  getSession,
  startStream,
  stopStream,
  destroySession,
  touchSession,
  getSessionCount,
  currentStrategy
} from './lib/session-manager';
import { parseQuality, parseMode, availableQualities } from './lib/quality';
import { getCaps } from './lib/hw-accel';
import { log, type LogLevel } from './lib/logger';
import { AUDIO_COPY_CODECS } from './lib/stream-strategy';
import { probeAudioMetadata } from './lib/ffprobe';
import { getCoverArt } from './lib/cover-art';
import { DEFAULT_READ_HIGH_WATER_SEC, DEFAULT_READ_LOW_WATER_SEC } from './config';

// 兼容两种运行位置：src/server.ts（vitest）→ 仓库根/public；dist/index.mjs|index.cjs → 包根/public
// CJS 产物中 esbuild 把 import.meta 垫成空对象（import.meta.url → undefined），退回 __filename
const here = path.dirname(
  typeof __filename === 'string' ? __filename : fileURLToPath(import.meta.url)
);
const publicDir = path.resolve(here, '../public');

// 前端 TS 构建产物（player.html 等，见 vite.config.client.ts）：
// dist 产物模式下与 public 同级（here=<pkg>/dist → <pkg>/dist/client）；
// 源码模式（vitest，here=<repo>/src）下同一相对路径解析到 <repo>/dist/client，两种位置统一。
// 不要把 <repo>/src/client 加进候选：那是未编译的前端源码，命中后静态服务会指错目录，
// server.test 的 dist/client 断言也随之空转。
const clientDir = [path.resolve(here, '../dist/client')].find((p) => existsSync(p));

export function createApp(options: {
  staticPlayer?: boolean;
  /** 读泵水位线（秒），经 /api/player-config 下发给前端播放器 */
  playerConfig?: { readHighWaterSec: number; readLowWaterSec: number };
} = {}): Express {
  const app = express();

  // 启动即探测硬件能力（结果缓存，供会话决策与状态查询）
  const hwCapsPromise = getCaps();

  app.use(express.json());
  if (options.staticPlayer !== false) {
    // 先 public（demo 页）后 dist/client（播放器页）：两目录文件名不冲突，
    // 顺序仅决定同名文件（不存在）的优先级
    app.use(express.static(publicDir));
    if (clientDir) app.use(express.static(clientDir));
  }

  // 以下路由与旧 server.js 逐行一致（模块导入换成 src/lib/*.ts；app.listen 移除）：
  // createSession/getSession/startStream/stopStream/destroySession/touchSession/
  // getSessionCount/currentStrategy 的用法、CORS 头、close handler 的
  // session.process === myProc 校验均不动。

  // 创建会话
  app.post('/api/sessions', async (req, res) => {
    try {
      const { url, quality, mode, audioCopyCodecs } = req.body ?? {};
      if (!url) {
        return res.status(400).json({ error: 'url is required' });
      }
      // 音频编码能力协商：非数组 400；数组值过滤到内置白名单交集（未知值忽略不报错）
      if (audioCopyCodecs !== undefined && !Array.isArray(audioCopyCodecs)) {
        return res.status(400).json({ error: 'audioCopyCodecs 需为字符串数组' });
      }
      const negotiated = Array.isArray(audioCopyCodecs)
        ? (audioCopyCodecs as unknown[]).filter(
            (c): c is string => typeof c === 'string' && (AUDIO_COPY_CODECS as readonly string[]).includes(c)
          )
        : undefined;
      // 画质档/解码模式：非法值 400；合法值持久化到会话（后续流请求沿用）
      const q = parseQuality(quality ?? 'origin');
      const m = parseMode(mode ?? 'auto');
      if (!q) return res.status(400).json({ error: `invalid quality: ${quality}` });
      if (!m) return res.status(400).json({ error: `invalid mode: ${mode}` });

      const session = await createSession(url, { quality: q, mode: m, audioCopyCodecs: negotiated });
      // 画质档必须在源可用范围内（不放大）；不可用时立即销毁会话，不留副作用
      if (!availableQualities(session.probeResult).includes(q)) {
        destroySession(session.id);
        return res.status(400).json({
          error: `quality ${q} 不可用（源 ${session.probeResult.width}x${session.probeResult.height}）`
        });
      }
      const strategy = currentStrategy(session);
      const caps = await hwCapsPromise;
      if (session.probeResult.kind === 'audio') {
        const srcCodec = session.probeResult.audio?.codec ?? 'unknown';
        log.info(
          `session:${session.id}`,
          `创建（音频） url=${url} strategy=${strategy.label} codec=${srcCodec}` +
          ` negotiated=${negotiated ? negotiated.join(',') : '全部'} quality=${q} mode=${m}`
        );
        return res.json({
          sessionId: session.id,
          kind: 'audio',
          duration: session.probeResult.duration,
          // 音频会话 codec 即源音频编码名
          codec: srcCodec,
          audioCodec: srcCodec,
          sampleRate: session.probeResult.audio?.sampleRate ?? 0,
          channels: session.probeResult.audio?.channels ?? 0,
          // copy 时前端拿到的就是源编码；转码后恒为 aac
          outputAudioCodec: strategy.audio === 'copy' ? srcCodec : 'aac',
          streamMode: strategy.label,                       // copy | sw
          qualities: availableQualities(session.probeResult),
          hwAvailable: caps.encoder !== 'libx264',
          requestedQuality: q,
          requestedMode: m
        });
      }
      log.info(
        `session:${session.id}`,
        `创建 url=${url} strategy=${strategy.label}` +
        ` codec=${session.probeResult.codec}/${session.probeResult.pixFmt}` +
        ` quality=${q} mode=${m}`
      );

      res.json({
        sessionId: session.id,
        kind: 'video',
        duration: session.probeResult.duration,
        width: session.probeResult.width,
        height: session.probeResult.height,
        codec: session.probeResult.codec,
        // 输出视频恒为 H.264；音频存在时恒为 AAC（拷贝或转码）
        audioCodec: session.probeResult.audio ? 'aac' : null,
        pixFmt: session.probeResult.pixFmt,
        streamMode: strategy.label,                       // copy | hw | sw
        encoder: strategy.encoder || strategy.label,      // 直通时无编码器
        hw: strategy.label === 'hw',
        // 可用画质档（降序，origin 恒在末位）与硬编可用性（前端渲染菜单/显隐"硬解"选项）
        qualities: availableQualities(session.probeResult),
        hwAvailable: caps.encoder !== 'libx264',
        requestedQuality: q,
        requestedMode: m
      });
    } catch (err) {
      log.error('session', `创建失败: ${(err as Error).message}`);
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // 获取 fMP4 流
  app.get('/api/sessions/:id/stream', (req, res) => {
    const session = getSession(req.params.id);
    if (!session) {
      return res.status(404).json({ error: 'Session not found' });
    }

    const startTime = parseFloat(String(req.query.start)) || 0;

    // 可选画质/解码参数：非法值 400；合法值经 startStream 持久化到会话
    const quality = req.query.quality !== undefined ? parseQuality(req.query.quality) : undefined;
    const mode = req.query.mode !== undefined ? parseMode(req.query.mode) : undefined;
    if (req.query.quality !== undefined && !quality) {
      return res.status(400).json({ error: `invalid quality: ${req.query.quality}` });
    }
    if (req.query.mode !== undefined && !mode) {
      return res.status(400).json({ error: `invalid mode: ${req.query.mode}` });
    }
    // 显式携带合法画质档时，还需在源可用范围内（不放大）；未携带沿用会话已持久化值
    if (quality && !availableQualities(session.probeResult).includes(quality)) {
      return res.status(400).json({
        error: `quality ${quality} 不可用（源 ${session.probeResult.width}x${session.probeResult.height}）`
      });
    }

    // 设置 CORS 头
    res.setHeader('Access-Control-Allow-Origin', '*');
    // 音频会话的头推迟到首字节：copy 可能在零字节时降级，头必须反映实际生效的策略输出；
    // 视频会话保持今天的同步行为（Content-Type 立即设置，不加新头）
    const isAudio = session.probeResult.kind === 'audio';
    let audioHeadersSent = false;
    if (!isAudio) {
      res.setHeader('Content-Type', 'video/mp4');
    }

    let isClientConnected = true;

    const myProc = startStream(
      session,
      startTime,
      (chunk) => {
        if (isAudio && !audioHeadersSent) {
          audioHeadersSent = true;
          res.setHeader('Content-Type', 'audio/mp4');
          // 首字节时策略已定（降级只发生在零字节前），按实际输出编码下发
          const outCodec = currentStrategy(session).audio === 'copy'
            ? session.probeResult.audio?.codec ?? 'unknown'
            : 'aac';
          res.setHeader('X-Fmp4-Output-Codec', outCodec);
        }
        if (isClientConnected) {
          res.write(chunk);
        }
      },
      (err) => {
        log.error(`session:${session.id}`, `流错误: ${err.message}`);
        if (isClientConnected && !res.writableEnded) {
          // 音频且尚未下发任何头:错误发生在首字节前(全策略零字节失败)。
          // 必须以 502 暴露——200 空体会让前端建成 MediaSource 后 reader 直接 done,
          // canplay/onError 都不触发,表现为无声卡死且无任何报错。502 走前端恢复链
          // (!resp.ok → handleStreamFailure → 重试/重建 → 终态错误)。
          // 视频会话保持今天的行为(res.end 空响应,逐字节不变)。
          if (isAudio && !audioHeadersSent) {
            res.status(502).json({ error: '音频流启动失败: ' + err.message });
            return;
          }
          res.end();
        }
      },
      () => {
        if (isClientConnected && !res.writableEnded) {
          res.end();
        }
      },
      { quality: quality ?? undefined, mode: mode ?? undefined }
    );

    // 客户端断开时只停止「本请求」启动的进程；若已被更新的 seek 请求替换，
    // 则不能误杀新进程（session.process !== myProc）。
    req.on('close', () => {
      isClientConnected = false;
      if (session.process === myProc) {
        stopStream(session);
      }
    });
  });

  // 销毁会话
  app.delete('/api/sessions/:id', (req, res) => {
    const session = getSession(req.params.id);
    if (!session) {
      return res.status(404).json({ error: 'Session not found' });
    }
    destroySession(req.params.id, '客户端请求');
    res.json({ ok: true });
  });

  // 播放器运行配置：读泵水位线（前端 pumpReader 据此暂停/恢复读取）。
  // startServer 未定制时返回默认值，前端以其为兜底
  app.get('/api/player-config', (_req, res) => {
    res.json({
      readHighWaterSec: options.playerConfig?.readHighWaterSec ?? DEFAULT_READ_HIGH_WATER_SEC,
      readLowWaterSec: options.playerConfig?.readLowWaterSec ?? DEFAULT_READ_LOW_WATER_SEC
    });
  });

  // 音频元数据：标题/艺人/专辑/时长/封面存在性（一次性 ffprobe，不建会话）
  app.get('/api/audio/metadata', async (req, res) => {
    const src = String(req.query.src ?? '');
    if (!src) {
      return res.status(400).json({ error: 'src is required' });
    }
    try {
      const meta = await probeAudioMetadata(src);
      res.json({
        title: meta.title,
        artist: meta.artist,
        album: meta.album,
        durationSec: meta.durationSec,
        hasCover: meta.hasCover,
        lyrics: meta.lyrics
      });
    } catch (err) {
      log.warn('audio', `元数据提取失败 src=${src}: ${(err as Error).message}`);
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // 音频内嵌封面：统一转 jpeg 下发（无封面 404）
  app.get('/api/audio/cover', async (req, res) => {
    const src = String(req.query.src ?? '');
    if (!src) {
      return res.status(400).json({ error: 'src is required' });
    }
    try {
      const buf = await getCoverArt(src);
      if (!buf) {
        return res.status(404).json({ error: '源不包含内嵌封面' });
      }
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.send(buf);
    } catch (err) {
      log.warn('audio', `封面提取失败 src=${src}: ${(err as Error).message}`);
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // 健康检查
  app.get('/api/status', async (req, res) => {
    const caps = await hwCapsPromise;
    res.json({
      activeSessions: getSessionCount(),
      hw: {
        encoder: caps.encoder,
        label: caps.label,
        mode: caps.mode
      }
    });
  });

  // 前端日志上报：浏览器端播放器日志（console 输出的同一份）批量发到这里，
  // 经统一 logger 以 [fmp4][client <tag>] 前缀输出，服务端一处看全前后端日志
  app.post('/api/logs', (req, res) => {
    const { entries } = (req.body ?? {}) as {
      entries?: Array<{ level?: string; tag?: string; message?: string }>;
    };
    if (!Array.isArray(entries) || entries.length === 0) {
      return res.status(400).json({ error: 'entries is required' });
    }
    // 上限防御：单批最多 100 条，单条消息截断到 2000 字符，防止异常客户端刷屏
    const batch = entries.slice(0, 100);
    for (const e of batch) {
      const level: LogLevel =
        e.level === 'warn' || e.level === 'error' ? e.level : 'info';
      const tag = typeof e.tag === 'string' && e.tag ? e.tag : 'player';
      const message = typeof e.message === 'string' ? e.message.slice(0, 2000) : '';
      if (!message) continue;
      log[level](`client ${tag}`, message);
    }
    res.json({ ok: true });
  });

  return app;
}

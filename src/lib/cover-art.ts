// src/lib/cover-art.ts — 音频内嵌封面提取：attached_pic 流 → 统一转 jpeg 下发。
// 一次性请求（不建会话），内存 LRU 缓存避免重复起 ffmpeg 提取同一封面。
import { spawn } from 'child_process';
import { getFfmpegPath } from './ffmpeg-path';
import { normalizeLocalhostUrl } from './url';
import { probeAudioMetadata } from './ffprobe';
import { log } from './logger';

/** 缓存总字节上限；超限按最旧逐出（插入序即访问序，Map 重插刷新） */
const CACHE_MAX_BYTES = 8 * 1024 * 1024;
const cache = new Map<string, Buffer>();
let cacheBytes = 0;

function cachePut(key: string, buf: Buffer): void {
  const prev = cache.get(key);
  if (prev) {
    cacheBytes -= prev.length;
    cache.delete(key);
  }
  cache.set(key, buf);
  cacheBytes += buf.length;
  while (cacheBytes > CACHE_MAX_BYTES) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    const evicted = cache.get(oldest.value);
    cacheBytes -= evicted ? evicted.length : 0;
    cache.delete(oldest.value);
  }
}

/**
 * 提取音频内嵌封面，统一重编码为 jpeg（规避 png/jpeg Content-Type 分叉）。
 * 无封面返回 null；缓存命中前先经 probeAudioMetadata 判 hasCover（false 直接返回，不 spawn）。
 */
export async function getCoverArt(url: string): Promise<Buffer | null> {
  const meta = await probeAudioMetadata(url).catch(() => null);
  if (!meta || !meta.hasCover) return null;
  const hit = cache.get(url);
  if (hit) {
    // 重插刷新访问序（LRU 语义）
    cache.delete(url);
    cache.set(url, hit);
    return hit;
  }
  return extract(url);
}

function extract(url: string): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const args = [
      '-v', 'error',
      // 不带 -ss：mp3 的 attached_pic 包位于 ID3 附近的 seek 边界，输入 seek 会随机丢帧
      // （实测同文件同命令输出 0/3024/8738 字节波动）；单帧封面也无需 seek
      '-i', normalizeLocalhostUrl(url),
      '-map', '0:v:0',
      '-frames:v', '1',
      '-vf', 'format=yuvj420p',
      '-c:v', 'mjpeg',
      '-f', 'image2pipe',
      'pipe:1'
    ];
    const proc = spawn(getFfmpegPath(), args, { windowsHide: true });
    const chunks: Buffer[] = [];
    let stderr = '';

    const TIMEOUT_MS = 15000;
    const timer = setTimeout(() => proc.kill(), TIMEOUT_MS);
    timer.unref && timer.unref();

    proc.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    proc.stderr.on('data', (chunk: Buffer) => { stderr += chunk; });

    proc.on('close', () => {
      clearTimeout(timer);
      const buf = Buffer.concat(chunks);
      if (buf.length === 0) {
        // 无可提取数据（封面轨异常等）：按无封面处理，stderr 留给日志
        if (stderr.trim()) {
          log.warn('cover', `提取无输出: ${stderr.slice(-200)}`);
        }
        return resolve(null);
      }
      cachePut(url, buf);
      resolve(buf);
    });

    proc.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

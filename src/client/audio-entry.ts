// src/client/audio-entry.ts — 音频页装配：解析 URL 参数 → 元数据 → 创建音频会话 → 挂载 UI。
// URL 参数：
//   src       必需，音频地址（encodeURIComponent 后传入）
//   autoplay  1（默认）| 0；宿主 iframe 需带 allow="autoplay"（点击起播覆盖层兜底）
//   volume    初始音量：0~1（小数）或 1~100（百分数），默认走 localStorage 缓存
//   mute      1 静音起播，0 显式不静音（默认 0）
//   highwater/lowwater 读泵水位线覆盖（秒），非法组合回退音频默认 300/120
import { PlayerCore, type PlayerCoreCallbacks } from './player-core';
import { mountAudioUI } from './audio-ui';
import { clientLog } from './logger';
import { loadVolumeCache } from './volume-persist';
import './audio.css';

// 音频默认水位线：远大于视频页(45/15)。依据——音频单文件体积小(flac 高码率约 130KB/s,
// 300s ≈ 39MB,远低于 MSE 配额),整首/大半首一次缓冲完:段内任意 seek 即时命中不重建流,
// 网络抖动容忍度高;长音频(有声书等)领先 5 分钟也已足够,配额压力由停泵自愈兜底。
// 宿主可用 URL 参数逐页覆盖(highwater/lowwater)。
const DEFAULT_HIGH_WATER = 300;
const DEFAULT_LOW_WATER = 120;

interface AudioMeta {
  title: string;
  artist: string | null;
  album: string | null;
  durationSec: number;
  hasCover: boolean;
  lyrics: string | null;
}

async function main(): Promise<void> {
  const app = document.getElementById('app');
  if (!app) return;

  const params = new URLSearchParams(location.search);
  const src = params.get('src');
  if (!src) {
    app.textContent = '缺少 src 参数，请使用 /audio.html?src=<encoded> 访问';
    return;
  }
  const autoplay = params.get('autoplay') !== '0';

  // 只显示 loading 图标，不加文案
  const spinner = document.createElement('span');
  spinner.className = 'audio-loader';
  app.appendChild(spinner);

  // 元数据（标题回退由服务端处理）：失败显示错误文案
  let meta: AudioMeta;
  try {
    const res = await fetch('/api/audio/metadata?src=' + encodeURIComponent(src));
    if (!res.ok) {
      const err = await res.json().catch(() => ({}) as { error?: string });
      throw new Error(err.error || 'HTTP ' + res.status);
    }
    meta = await res.json() as AudioMeta;
  } catch (e) {
    clientLog.error('audio', `元数据获取失败: ${(e as Error).message}`);
    spinner.classList.add('hidden');
    app.textContent = '加载失败: ' + (e as Error).message;
    return;
  }

  // 水位线：服务端配置为基础，URL 参数逐页覆盖；非法组合回退默认（与视频页同款校验）
  const hiParam = parsePositiveNumber(params.get('highwater'));
  const loParam = parsePositiveNumber(params.get('lowwater'));
  const highWater = hiParam ?? DEFAULT_HIGH_WATER;
  const lowWater = loParam ?? DEFAULT_LOW_WATER;
  const waterValid = highWater > 0 && lowWater > 0 && lowWater < highWater;

  // 回调容器：create 先挂空壳，mountAudioUI 后由 UI 层接管渲染
  const callbacks: PlayerCoreCallbacks = {};
  let core: PlayerCore;
  try {
    core = await PlayerCore.create(
      src,
      {
        kind: 'audio',
        readHighWaterSec: waterValid ? highWater : DEFAULT_HIGH_WATER,
        readLowWaterSec: waterValid ? lowWater : DEFAULT_LOW_WATER
      },
      callbacks
    );
  } catch (e) {
    clientLog.error('audio', `会话创建失败: ${(e as Error).message}`);
    spinner.classList.add('hidden');
    app.textContent = '加载失败: ' + (e as Error).message;
    return;
  }
  spinner.classList.add('hidden');

  // 初始音量/静音：URL 显式传参 > localStorage 缓存 > 默认（1 / 不静音）
  const volumeCache = loadVolumeCache();
  const volumeParam = parseVolume(params.get('volume'));
  const muteExplicit = params.has('mute');
  const muteParam = params.get('mute') === '1';
  core.video.volume = volumeParam ?? volumeCache.volume ?? 1;
  core.video.muted = volumeParam === 0
    ? true
    : muteExplicit ? muteParam : volumeCache.muted ?? false;

  mountAudioUI({
    root: app,
    core,
    callbacks,
    info: { title: meta.title, artist: meta.artist, album: meta.album, hasCover: meta.hasCover },
    coverUrl: meta.hasCover ? '/api/audio/cover?src=' + encodeURIComponent(src) : null,
    lyrics: meta.lyrics ?? null
  });
  core.start(0, autoplay);
}

function parseVolume(v: string | null): number | null {
  if (v === null || v === '') return null;
  const n = Number(v);
  if (!isFinite(n) || n < 0) return null;
  // ≤1 按小数音量（0~1），>1 按百分数（1~100）
  return n <= 1 ? Math.min(n, 1) : Math.min(n, 100) / 100;
}

function parsePositiveNumber(v: string | null): number | null {
  if (v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

void main();

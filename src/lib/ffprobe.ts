// src/lib/ffprobe.ts
import { spawn } from 'child_process';
import { getFfprobePath } from './ffmpeg-path';
import { normalizeLocalhostUrl } from './url';

export interface AudioInfo { codec: string; channels: number; sampleRate: number; }
export interface ProbeResult {
  /** 媒体类型：video=含视频轨；audio=纯音频（视频字段置 0/空串，codec 为音频编码名） */
  kind: 'video' | 'audio';
  duration: number; width: number; height: number;
  codec: string; pixFmt: string; profile: string; fps: number;
  audio: AudioInfo | null;
  /** 存在内嵌封面流（mp3/flac 的 attached_pic） */
  hasCover: boolean;
}

export interface AudioMetadata {
  title: string;
  artist: string | null;
  album: string | null;
  durationSec: number;
  hasCover: boolean;
  /** 歌词原始文本(通常为 LRC;取首个 lyrics* 标签,无则 null) */
  lyrics: string | null;
  codec: string;
  sampleRate: number;
  channels: number;
}

interface FfprobeStream {
  codec_type: string;
  codec_name?: string;
  pix_fmt?: string;
  profile?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  channels?: number;
  sample_rate?: number;
  disposition?: { attached_pic?: number };
}

interface FfprobeOutput {
  streams: FfprobeStream[];
  format: { duration: string; tags?: Record<string, string> };
}

/** 跑一次 ffprobe -show_format -show_streams，返回解析后的 JSON（probe 与 probeAudioMetadata 共用） */
function runFfprobe(url: string): Promise<FfprobeOutput> {
  return new Promise((resolve, reject) => {
    const ffprobePath = getFfprobePath();
    const args = [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      // localhost 在 Windows 上解析为 ::1，IPv4-only 服务会连接挂死，重写为 127.0.0.1
      normalizeLocalhostUrl(url)
    ];

    const proc = spawn(ffprobePath, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';

    const TIMEOUT_MS = 15000;
    const timer = setTimeout(() => {
      proc.kill();
      reject(new Error('ffprobe timed out after 15s'));
    }, TIMEOUT_MS);
    timer.unref && timer.unref();

    proc.stdout!.on('data', (chunk) => { stdout += chunk; });
    proc.stderr!.on('data', (chunk) => { stderr += chunk; });

    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        return reject(new Error(`ffprobe exited with code ${code}: ${stderr}`));
      }
      try {
        resolve(JSON.parse(stdout) as FfprobeOutput);
      } catch (err) {
        reject(new Error(`Failed to parse ffprobe output: ${(err as Error).message}`));
      }
    });

    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`Failed to spawn ffprobe: ${err.message}`));
    });
  });
}

/**
 * 探测媒体流信息。视频流选择排除 attached_pic（mp3/flac 的内嵌封面也是
 * codec_type==='video' 的流，不排除会被封面顶替真视频流位置）。
 */
export async function probe(url: string): Promise<ProbeResult> {
  const data = await runFfprobe(url);
  const videoStreams = data.streams.filter(
    s => s.codec_type === 'video' && s.disposition?.attached_pic !== 1
  );
  const hasCover = data.streams.some(
    s => s.codec_type === 'video' && s.disposition?.attached_pic === 1
  );
  const audioStream = data.streams.find(s => s.codec_type === 'audio');

  // 纯音频文件：视频字段置 0/空串，codec 填音频编码名（会话响应用）
  if (videoStreams.length === 0) {
    if (!audioStream) {
      throw new Error('源不包含可播放的媒体流');
    }
    return {
      kind: 'audio',
      duration: parseFloat(data.format.duration) || 0,
      width: 0,
      height: 0,
      codec: audioStream.codec_name || 'unknown',
      pixFmt: '',
      profile: '',
      fps: 0,
      audio: {
        codec: audioStream.codec_name || 'unknown',
        channels: Number(audioStream.channels) || 0,
        sampleRate: Number(audioStream.sample_rate) || 0
      },
      hasCover
    };
  }

  const videoStream = videoStreams[0];
  // 帧率：优先平均帧率（VFR 源更真实），回退基准帧率
  const fr = videoStream.avg_frame_rate && videoStream.avg_frame_rate !== '0/0'
    ? videoStream.avg_frame_rate : videoStream.r_frame_rate;
  const [num, den] = String(fr || '0/1').split('/').map(Number);
  const fps = num > 0 && den > 0 ? num / den : 0;
  return {
    kind: 'video',
    duration: parseFloat(data.format.duration) || 0,
    width: videoStream.width || 0,
    height: videoStream.height || 0,
    codec: videoStream.codec_name || 'unknown',
    pixFmt: videoStream.pix_fmt || 'unknown',
    profile: videoStream.profile || 'unknown',
    fps: Math.round(fps * 100) / 100,
    audio: audioStream ? {
      codec: audioStream.codec_name || 'unknown',
      channels: Number(audioStream.channels) || 0,
      sampleRate: Number(audioStream.sample_rate) || 0
    } : null,
    hasCover
  };
}

/** 标题回退：decodeURIComponent（畸形编码回退原文）→ basename → 去扩展名 */
export function titleFromUrl(url: string): string {
  let decoded = url;
  try {
    decoded = decodeURIComponent(url);
  } catch { /* 畸形编码：回退原文 */ }
  const base = decoded.split(/[\\/]/).pop() ?? decoded;
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

/** 容器 tags 按键名不区分大小写取值（id3/不同容器大小写不一致） */
function pickTag(tags: Record<string, string> | undefined, key: string): string | null {
  if (!tags) return null;
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(tags)) {
    if (k.toLowerCase() === lower && typeof v === 'string' && v.length > 0) return v;
  }
  return null;
}

/**
 * 歌词标签提取:键名跨容器不统一(flac 大写 LYRICS、m4a/mp3 lyrics、
 * mp3 USLT 帧为 lyrics-eng/lyrics-chi 等带语言后缀),统一前缀匹配;
 * 优先无后缀的 lyrics,否则取首个 lyrics-* 非空值。
 */
function pickLyrics(tags: Record<string, string> | undefined): string | null {
  if (!tags) return null;
  let suffixed: string | null = null;
  for (const [k, v] of Object.entries(tags)) {
    if (!/^lyrics(\b|-|$)/i.test(k)) continue;
    if (typeof v !== 'string' || v.length === 0) continue;
    if (k.toLowerCase() === 'lyrics') return v;
    if (!suffixed) suffixed = v;
  }
  return suffixed;
}

/**
 * 提取音频元数据（标题/艺人/专辑/时长/封面存在性），一次性 ffprobe，
 * 不建会话、不入会话生命周期。无音频流时抛错（路由层转为 400）。
 */
export async function probeAudioMetadata(url: string): Promise<AudioMetadata> {
  const data = await runFfprobe(url);
  const audioStream = data.streams.find(s => s.codec_type === 'audio');
  if (!audioStream) {
    throw new Error('源不包含音频流');
  }
  return {
    title: pickTag(data.format.tags, 'title') ?? titleFromUrl(url),
    artist: pickTag(data.format.tags, 'artist'),
    album: pickTag(data.format.tags, 'album'),
    durationSec: parseFloat(data.format.duration) || 0,
    hasCover: data.streams.some(
      s => s.codec_type === 'video' && s.disposition?.attached_pic === 1
    ),
    lyrics: pickLyrics(data.format.tags),
    codec: audioStream.codec_name || 'unknown',
    sampleRate: Number(audioStream.sample_rate) || 0,
    channels: Number(audioStream.channels) || 0
  };
}

// test/helpers/samples.ts
// 用捆绑的 ffmpeg 生成测试样本（懒加载，生成一次后复用）
import { execFileSync } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';

import { getFfmpegPath } from '../../src/lib/ffmpeg-path';

export interface Samples {
  dir: string;
  h264Aac: string;
  h264NoAudio: string;
  h264Hi10: string;
  hevcHi10: string;
  hevc8: string;
  h264Aac1080: string;   // 1080p H.264+AAC：画质档 e2e 用（可提供 720p 档位）
  // 音频样本：探测/策略/端点/e2e 用
  mp3Cover: string;      // mp3 + id3 元数据 + 内嵌 png 封面（attached_pic）
  mp3NoCover: string;    // mp3 无封面
  mp3Lyrics: string;     // mp3 + USLT 歌词标签（ffprobe tags.lyrics-* 路径）
  flacLyrics: string;    // flac + LYRICS vorbis comment（ffprobe tags.LYRICS 路径）
  mp3Long: string;       // 30 秒 mp3：e2e 渐进输出用（1s 样本单 chunk 装得下，测不出分片）
  wav51: string;         // 5.1 声道 pcm：转码 aformat 布局 clamp 的真实执行（评审 I-3）
  wav192k: string;       // 192kHz pcm：-ar 96000 clamp 的真实执行（评审 I-3）
  flacFile: string;      // flac（copy 白名单）
  wavPcm: string;        // pcm_s16le（白名单外 → 转码路径）
  opusOgg: string;       // opus/ogg（copy 白名单）
}

let cache: Samples | null = null;

// 1 秒 320x240 样本，足够 probe/冒烟验证
export function ensureSamples(): Samples {
  if (cache) return cache;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffmpeg-player-test-'));
  const ff = getFfmpegPath();

  const gen = (file: string, videoArgs: string[], audioArgs: string[] | null, size = '320x240'): string => {
    const out = path.join(dir, file);
    const args = [
      '-v', 'error',
      '-f', 'lavfi', '-i', `testsrc=duration=1:size=${size}:rate=30`,
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1'
    ];
    if (audioArgs === null) {
      args.push('-an');
    }
    args.push(...videoArgs, '-shortest', '-y', out);
    execFileSync(ff, args, { stdio: 'pipe', windowsHide: true });
    return out;
  };

  // 纯音频样本：sine 单输入，无视频流
  const genAudio = (file: string, audioArgs: string[], extra: string[] = [], duration = 1): string => {
    const out = path.join(dir, file);
    const args = [
      '-v', 'error',
      '-f', 'lavfi', '-i', `sine=frequency=440:duration=${duration}`,
      ...extra,
      ...audioArgs,
      '-y', out
    ];
    execFileSync(ff, args, { stdio: 'pipe', windowsHide: true });
    return out;
  };

  // 封面 png：testsrc 单帧
  const coverPng = path.join(dir, 'cover.png');
  execFileSync(ff, [
    '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc=duration=1:size=320x320:rate=1',
    '-frames:v', '1', '-y', coverPng
  ], { stdio: 'pipe', windowsHide: true });

  const mp3BaseArgs = ['-c:a', 'libmp3lame', '-b:a', '128k'];

  cache = {
    dir,
    // H.264 8bit yuv420p + AAC → 应命中直通路径
    h264Aac: gen('h264_aac.mp4', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac'], []),
    // H.264 无音频 → 直通但 -an
    h264NoAudio: gen('h264_noaudio.mp4', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p'], null),
    // 10bit H.264 → 浏览器不可解，必须转码
    h264Hi10: gen('h264_hi10.mp4', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p10le', '-profile:v', 'high10'], null),
    // HEVC Main10 → 软解 + 硬编（10bit 帧无法直接交给 H.264 硬件编码器）
    hevcHi10: gen('hevc_hi10.mp4', ['-c:v', 'libx265', '-pix_fmt', 'yuv420p10le', '-preset', 'ultrafast', '-x265-params', 'log-level=error'], null),
    // HEVC 8bit → 可硬解 + 硬编
    hevc8: gen('hevc8.mp4', ['-c:v', 'libx265', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast', '-x265-params', 'log-level=error'], null),
    // 1080p H.264+AAC → 画质档 e2e（720p 严格低于源，可缩放）
    h264Aac1080: gen('h264_aac_1080.mp4', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac'], [], '1920x1080'),
    // mp3 + 内嵌封面（attached_pic）+ id3 元数据：attached_pic 识别的探测哨兵
    mp3Cover: genAudio('mp3_cover.mp3', [...mp3BaseArgs, '-map', '0:a', '-map', '1:v', '-c:v', 'png', '-disposition:v', 'attached_pic'], [
      '-i', coverPng,
      '-metadata', 'title=测试歌曲',
      '-metadata', 'artist=测试艺人',
      '-metadata', 'album=测试专辑'
    ]),
    mp3NoCover: genAudio('mp3_nocover.mp3', mp3BaseArgs),
    mp3Lyrics: genAudio('mp3_lyrics.mp3', [...mp3BaseArgs, '-id3v2_version', '3',
      '-metadata', 'lyrics=[00:01.00]第一行歌词\n[00:02.00]第二行歌词']),
    flacLyrics: genAudio('flac_lyrics.flac', ['-c:a', 'flac',
      '-metadata', 'lyrics=[00:01.00]第一行歌词\n[00:02.00]第二行歌词']),
    mp3Long: genAudio('mp3_long.mp3', ['-c:a', 'libmp3lame', '-b:a', '128k'], [], 30),
    wav51: genAudio('audio_51.wav', ['-ac', '6', '-c:a', 'pcm_s16le']),
    wav192k: genAudio('audio_192k.wav', ['-ar', '192000', '-c:a', 'pcm_s16le']),
    flacFile: genAudio('audio.flac', ['-c:a', 'flac']),
    wavPcm: genAudio('audio.wav', ['-c:a', 'pcm_s16le']),
    opusOgg: genAudio('audio.opus', ['-c:a', 'libopus'])
  };
  return cache;
}

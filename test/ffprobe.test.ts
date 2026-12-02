// test/ffprobe.test.ts
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { probe, probeAudioMetadata, titleFromUrl } from '../src/lib/ffprobe';
import { ensureSamples } from './helpers/samples';

test('probe 返回视频基础信息', async () => {
  const s = ensureSamples();
  const r = await probe(s.h264Aac);
  assert.strictEqual(r.width, 320);
  assert.strictEqual(r.height, 240);
  assert.strictEqual(r.codec, 'h264');
  assert.ok(r.duration > 0.5 && r.duration < 3, `duration=${r.duration}`);
});

test('probe 返回帧率（码率估算依据）', async () => {
  const s = ensureSamples();
  const r = await probe(s.h264Aac);
  assert.ok(r.fps > 20 && r.fps <= 60, `fps=${r.fps}`);
});

test('probe 返回像素格式（8bit yuv420p 判定直通的依据）', async () => {
  const s = ensureSamples();
  const r = await probe(s.h264Aac);
  assert.strictEqual(r.pixFmt, 'yuv420p');
});

test('probe 返回 profile', async () => {
  const s = ensureSamples();
  const r = await probe(s.h264Aac);
  assert.ok(typeof r.profile === 'string' && r.profile.length > 0);
});

test('probe 识别 AAC 音频流', async () => {
  const s = ensureSamples();
  const r = await probe(s.h264Aac);
  assert.ok(r.audio, 'audio should exist');
  assert.strictEqual(r.audio.codec, 'aac');
  assert.ok(r.audio.channels >= 1);
  assert.ok(r.audio.sampleRate > 0);
});

test('无音频流时 audio 为 null', async () => {
  const s = ensureSamples();
  const r = await probe(s.h264NoAudio);
  assert.strictEqual(r.audio, null);
});

test('10bit 源报告 yuv420p10le', async () => {
  const s = ensureSamples();
  const r = await probe(s.h264Hi10);
  assert.strictEqual(r.pixFmt, 'yuv420p10le');
});

// ===== 音频探测（kind / hasCover） =====

test('probe 识别 mp3 为音频文件且封面流不被当成视频流', async () => {
  const s = ensureSamples();
  const r = await probe(s.mp3Cover);
  assert.strictEqual(r.kind, 'audio');
  // 关键哨兵：attached_pic 封面流没有顶替视频流位置
  assert.strictEqual(r.codec, 'mp3');
  assert.strictEqual(r.width, 0);
  assert.strictEqual(r.height, 0);
  assert.strictEqual(r.hasCover, true);
  assert.ok(r.audio, 'audio should exist');
  assert.strictEqual(r.audio.codec, 'mp3');
});

test('probe 识别无封面 mp3，hasCover 为 false', async () => {
  const s = ensureSamples();
  const r = await probe(s.mp3NoCover);
  assert.strictEqual(r.kind, 'audio');
  assert.strictEqual(r.hasCover, false);
  assert.strictEqual(r.codec, 'mp3');
});

test('probe 识别 flac/wav/opus 为音频文件', async () => {
  const s = ensureSamples();
  assert.strictEqual((await probe(s.flacFile)).kind, 'audio');
  assert.strictEqual((await probe(s.wavPcm)).kind, 'audio');
  assert.strictEqual((await probe(s.opusOgg)).kind, 'audio');
});

test('probe 视频文件 kind 为 video 且无封面标记（视频路径不变）', async () => {
  const s = ensureSamples();
  const r = await probe(s.h264Aac);
  assert.strictEqual(r.kind, 'video');
  assert.strictEqual(r.hasCover, false);
});

test('probeAudioMetadata 从 id3 取标题/艺人/专辑', async () => {
  const s = ensureSamples();
  const m = await probeAudioMetadata(s.mp3Cover);
  assert.strictEqual(m.title, '测试歌曲');
  assert.strictEqual(m.artist, '测试艺人');
  assert.strictEqual(m.album, '测试专辑');
  assert.strictEqual(m.hasCover, true);
  assert.ok(m.durationSec > 0.5 && m.durationSec < 3, `durationSec=${m.durationSec}`);
  assert.strictEqual(m.codec, 'mp3');
  assert.ok(m.sampleRate > 0);
  assert.ok(m.channels >= 1);
});

test('probeAudioMetadata 提取歌词:mp3 USLT 与 flac LYRICS 两种键形', async () => {
  const s = ensureSamples();
  const mp3 = await probeAudioMetadata(s.mp3Lyrics);
  assert.ok(mp3.lyrics, 'mp3 USLT 歌词应被提取');
  assert.ok(mp3.lyrics.includes('第一行歌词'), `lyrics=${JSON.stringify(mp3.lyrics)}`);
  assert.ok(mp3.lyrics.includes('第二行歌词'));
  const flac = await probeAudioMetadata(s.flacLyrics);
  assert.ok(flac.lyrics, 'flac LYRICS 歌词应被提取');
  assert.ok(flac.lyrics.includes('第二行歌词'));
  // 无歌词样本为 null
  assert.strictEqual((await probeAudioMetadata(s.mp3NoCover)).lyrics, null);
});

test('titleFromUrl 纯函数：解码、取 basename、去扩展名', () => {
  assert.strictEqual(titleFromUrl('http://h/a/b/%E6%B5%8B%E8%AF%95.mp3'), '测试');
  assert.strictEqual(titleFromUrl('file:///x/song.flac'), 'song');
  assert.strictEqual(titleFromUrl('C:\\music\\a%20b.wav'), 'a b');
  // 畸形编码回退原文
  assert.strictEqual(titleFromUrl('http://h/%E4%BD%A'), '%E4%BD%A');
});

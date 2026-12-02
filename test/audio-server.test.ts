// test/audio-server.test.ts — 音频会话路由 / 元数据 / 封面 / 流响应头（server 层）
import { test, expect, afterEach } from 'vitest';
import { startServer } from '../src/index';
import { ensureSamples } from './helpers/samples';

// eslint 风格豁免：测试断言字段众多，统一宽松类型
type Body = Record<string, any>;
const json = async (r: Response): Promise<Body> => (await r.json()) as Body;

let server: Awaited<ReturnType<typeof startServer>> | null = null;
afterEach(async () => {
  if (server) { await server.stop(); server = null; }
});

const postSession = async (url: string, body: object = {}): Promise<Response> =>
  fetch(`${server!.url}/api/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, ...body })
  });

test('音频 mp3 会话：kind/outputAudioCodec/qualities 按 copy 组装', async () => {
  const s = ensureSamples();
  server = await startServer({ port: 0 });
  const res = await postSession(s.mp3Cover);
  expect(res.ok).toBe(true);
  const body = await json(res);
  expect(body.kind).toBe('audio');
  expect(body.outputAudioCodec).toBe('mp3');
  expect(body.streamMode).toBe('copy');
  expect(body.qualities).toEqual(['origin']);
  expect(body.sampleRate).toBeGreaterThan(0);
  expect(body.channels).toBeGreaterThanOrEqual(1);
  expect(body.duration).toBeGreaterThan(0.5);
});

test('音频 wav + 窄协商 → sw 单步，outputAudioCodec 为 aac', async () => {
  const s = ensureSamples();
  server = await startServer({ port: 0 });
  const res = await postSession(s.wavPcm, { audioCopyCodecs: ['aac'] });
  expect(res.ok).toBe(true);
  const body = await json(res);
  expect(body.kind).toBe('audio');
  expect(body.streamMode).toBe('sw');
  expect(body.outputAudioCodec).toBe('aac');
});

test('audioCopyCodecs 非数组 → 400', async () => {
  const s = ensureSamples();
  server = await startServer({ port: 0 });
  const res = await postSession(s.mp3Cover, { audioCopyCodecs: 'x' });
  expect(res.status).toBe(400);
});

test('音频会话请求画质档 → 400（origin 恒可用，阶梯不可放大）', async () => {
  const s = ensureSamples();
  server = await startServer({ port: 0 });
  const res = await postSession(s.mp3Cover, { quality: '720p' });
  expect(res.status).toBe(400);
});

test('视频会话响应补 kind:video，其余字段不变（回归哨兵）', async () => {
  const s = ensureSamples();
  server = await startServer({ port: 0 });
  const res = await postSession(s.h264Aac);
  expect(res.ok).toBe(true);
  const body = await json(res);
  expect(body.kind).toBe('video');
  expect(body.codec).toBe('h264');
  expect(body.width).toBe(320);
  expect(body.height).toBe(240);
  expect(body.streamMode).toBe('copy');
  expect(body.audioCodec).toBe('aac');
});

// ===== 音频流响应头 =====

/** 取流并读到首个数据块（fetch 响应头随首字节到达） */
async function streamFirstChunk(url: string, query = ''): Promise<{ headers: Headers; first: Uint8Array; reader: ReadableStreamDefaultReader<Uint8Array> }> {
  const res = await fetch(`${server!.url}/api/sessions/${url}/stream${query}`);
  expect(res.ok).toBe(true);
  const reader = res.body!.getReader()!;
  const first = (await reader.read()).value!;
  return { headers: res.headers, first, reader };
}

test('音频 mp3 copy 流：audio/mp4 头 + X-Fmp4-Output-Codec 反映源编码，init 含 ftyp', async () => {
  const s = ensureSamples();
  server = await startServer({ port: 0 });
  const { sessionId } = await json(await postSession(s.mp3Cover));
  const { headers, first, reader } = await streamFirstChunk(sessionId);
  expect(headers.get('content-type')).toContain('audio/mp4');
  expect(headers.get('x-fmp4-output-codec')).toBe('mp3');
  // init segment（ftyp+moov）在前 64KB 内
  const head = Buffer.from(first.slice(0, Math.min(first.length, 65536))).toString('latin1');
  expect(head).toContain('ftyp');
  await reader.cancel();
});

test('窄协商跳 copy 的 mp3 流：头反映实际输出 aac', async () => {
  const s = ensureSamples();
  server = await startServer({ port: 0 });
  const { sessionId } = await json(await postSession(s.mp3Cover, { audioCopyCodecs: ['aac'] }));
  const { headers, reader } = await streamFirstChunk(sessionId);
  expect(headers.get('x-fmp4-output-codec')).toBe('aac');
  await reader.cancel();
});

test('视频流响应头逐字节不变：无新头、content-type 为 video/mp4', async () => {
  const s = ensureSamples();
  server = await startServer({ port: 0 });
  const { sessionId } = await json(await postSession(s.h264Aac));
  const { headers, reader } = await streamFirstChunk(sessionId);
  expect(headers.get('content-type')).toContain('video/mp4');
  expect(headers.get('x-fmp4-output-codec')).toBeNull();
  await reader.cancel();
});

// ===== metadata / cover 端点 =====

test('metadata 端点：id3 标签与封面标记', async () => {
  const s = ensureSamples();
  server = await startServer({ port: 0 });
  const res = await fetch(`${server.url}/api/audio/metadata?src=${encodeURIComponent(s.mp3Cover)}`);
  expect(res.ok).toBe(true);
  const body = await json(res);
  expect(body.title).toBe('测试歌曲');
  expect(body.artist).toBe('测试艺人');
  expect(body.album).toBe('测试专辑');
  expect(body.hasCover).toBe(true);
  expect(body.durationSec).toBeGreaterThan(0.5);
  expect(body.lyrics).toBeNull();
});

test('metadata 端点：歌词字段返回原始 LRC 文本', async () => {
  const s = ensureSamples();
  server = await startServer({ port: 0 });
  const res = await fetch(`${server.url}/api/audio/metadata?src=${encodeURIComponent(s.flacLyrics)}`);
  expect(res.ok).toBe(true);
  const body = await json(res);
  expect(typeof body.lyrics).toBe('string');
  expect(body.lyrics).toContain('[00:01.00]第一行歌词');
  expect(body.lyrics).toContain('[00:02.00]第二行歌词');
});

test('metadata 端点：缺 src → 400', async () => {
  server = await startServer({ port: 0 });
  const res = await fetch(`${server.url}/api/audio/metadata`);
  expect(res.status).toBe(400);
});

test('metadata 端点：无 tags 时标题回退去扩展名文件名', async () => {
  const s = ensureSamples();
  server = await startServer({ port: 0 });
  const res = await fetch(`${server.url}/api/audio/metadata?src=${encodeURIComponent(s.mp3NoCover)}`);
  expect(res.ok).toBe(true);
  const body = await json(res);
  expect(body.title).toBe('mp3_nocover');
  expect(body.hasCover).toBe(false);
});

test('cover 端点：有封面 200 jpeg，无封面 404，缺参 400', async () => {
  const s = ensureSamples();
  server = await startServer({ port: 0 });
  const ok = await fetch(`${server.url}/api/audio/cover?src=${encodeURIComponent(s.mp3Cover)}`);
  expect(ok.status).toBe(200);
  expect(ok.headers.get('content-type')).toContain('image/jpeg');
  expect(ok.headers.get('cache-control')).toContain('max-age=3600');
  const buf = Buffer.from(await ok.arrayBuffer());
  expect(buf[0]).toBe(0xff);
  expect(buf[1]).toBe(0xd8);

  const missing = await fetch(`${server.url}/api/audio/cover?src=${encodeURIComponent(s.mp3NoCover)}`);
  expect(missing.status).toBe(404);

  const noParam = await fetch(`${server.url}/api/audio/cover`);
  expect(noParam.status).toBe(400);
});

test('音频页静态服务：GET /audio.html 200 且引用音频构建产物', async () => {
  server = await startServer({ port: 0 });
  const res = await fetch(`${server.url}/audio.html`);
  expect(res.ok).toBe(true);
  const body = await res.text();
  // 构建产物将入口改写为带 hash 的 /assets/audio-*.js
  expect(body).toContain('/assets/audio-');
});

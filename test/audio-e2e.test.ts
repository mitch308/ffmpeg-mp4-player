// test/audio-e2e.test.ts — 音频流端到端：渐进输出 / init 单轨 / seek / 生命周期共用
import { test, expect, afterEach } from 'vitest';
import { startServer } from '../src/index';
import { setIdleConfirmDelayForTests } from '../src/lib/idle-monitor';
import { ensureSamples } from './helpers/samples';

// eslint 风格豁免：测试断言字段众多，统一宽松类型
type Body = Record<string, any>;
const json = async (r: Response): Promise<Body> => (await r.json()) as Body;

let server: Awaited<ReturnType<typeof startServer>> | null = null;
afterEach(async () => {
  setIdleConfirmDelayForTests(10_000); // 复位确认延迟，避免污染其他测试
  if (server) { await server.stop(); server = null; }
});

const postSession = async (url: string, body: object = {}): Promise<Response> =>
  fetch(`${server!.url}/api/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, ...body })
  });

test('音频流渐进输出：多次 read 均有数据（-frag_duration 分片生效）', async () => {
  const s = ensureSamples();
  server = await startServer({ port: 0 });
  const { sessionId } = await json(await postSession(s.mp3Long));
  const res = await fetch(`${server.url}/api/sessions/${sessionId}/stream`);
  expect(res.ok).toBe(true);
  const reader = res.body!.getReader()!;
  const first = await reader.read();
  const second = await reader.read();
  expect(first.value!.length).toBeGreaterThan(0);
  expect(second.value!.length).toBeGreaterThan(0);
  await reader.cancel();
});

test('音频 init segment 为音频单轨：含 soun、不含 vide（封面混入哨兵）', async () => {
  const s = ensureSamples();
  server = await startServer({ port: 0 });
  const { sessionId } = await json(await postSession(s.mp3Cover));
  const res = await fetch(`${server.url}/api/sessions/${sessionId}/stream`);
  const reader = res.body!.getReader()!;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (bytes < 65536) {
    const { value, done } = await reader.read();
    if (done || !value) break;
    chunks.push(value);
    bytes += value.length;
  }
  const head = Buffer.concat(chunks).toString('latin1');
  expect(head).toContain('ftyp');
  expect(head).toContain('soun');
  expect(head).not.toContain('vide');
  await reader.cancel();
});

test('音频 seek：同会话 start=0 与 start=0.5 均正常出流且响应头一致', async () => {
  const s = ensureSamples();
  server = await startServer({ port: 0 });
  const { sessionId } = await json(await postSession(s.mp3Long));
  const readOne = async (query: string) => {
    const res = await fetch(`${server!.url}/api/sessions/${sessionId}/stream${query}`);
    expect(res.ok).toBe(true);
    const reader = res.body!.getReader()!;
    const first = await reader.read();
    expect(first.value!.length).toBeGreaterThan(0);
    const headers = { ct: res.headers.get('content-type'), codec: res.headers.get('x-fmp4-output-codec') };
    await reader.cancel();
    return headers;
  };
  const h1 = await readOne('');
  const h2 = await readOne('?start=0.5');
  expect(h2.ct).toBe(h1.ct);
  expect(h2.codec).toBe(h1.codec);
});

test('音频会话阻塞 idle，销毁后 idle 到达（与视频共用状态机）', async () => {
  setIdleConfirmDelayForTests(500);
  const s = ensureSamples();
  server = await startServer({ port: 0 });
  // 先建会话再挂监听:服务启动时 Map 为空本来就会走一次启动空闲(README 语义),
  // 不能让那次合法 idle 污染「会话存续期间不得空闲」的断言
  const { sessionId } = await json(await postSession(s.mp3Cover));
  let idleFired = false;
  const idlePromise = new Promise<void>((resolve) => {
    server!.on('idle', () => { idleFired = true; resolve(); });
  });
  // 会话存活 > 2 倍确认期：不得发 idle
  await new Promise((r) => setTimeout(r, 1200));
  expect(idleFired).toBe(false);
  await fetch(`${server.url}/api/sessions/${sessionId}`, { method: 'DELETE' });
  // 销毁后确认期内 idle 必须到达
  await Promise.race([
    idlePromise,
    new Promise((_, rej) => setTimeout(() => rej(new Error('销毁会话后 idle 未到达')), 3000))
  ]);
});

test('活跃音频流存在时 stop() 正常返回', async () => {
  const s = ensureSamples();
  server = await startServer({ port: 0 });
  const { sessionId } = await json(await postSession(s.mp3Long));
  const res = await fetch(`${server.url}/api/sessions/${sessionId}/stream`);
  const reader = res.body!.getReader()!;
  expect((await reader.read()).value!.length).toBeGreaterThan(0);
  // stop 销毁会话断开响应；若清理链缺音频会话会死锁（vitest 超时判负）
  await server.stop();
  server = null;
  await reader.cancel().catch(() => { /* 响应已被服务端断开 */ });
});

// ===== 转码参数组合真实执行(评审 I-3)与 opus copy 端到端 =====

/** 通用断言:取流 → 头/渐进/init 单轨(init 断言累积到 64KB,首块可能只有 ftyp) */
async function assertAudioStream(src: string, expectedCodec: string, query = ''): Promise<void> {
  const { sessionId } = await json(await postSession(src));
  const res = await fetch(`${server!.url}/api/sessions/${sessionId}/stream${query}`);
  expect(res.ok).toBe(true);
  expect(res.headers.get('x-fmp4-output-codec')).toBe(expectedCodec);
  const reader = res.body!.getReader()!;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let reads = 0;
  while (bytes < 65536 && reads < 3) {
    const { value, done } = await reader.read();
    if (done || !value) break;
    chunks.push(value);
    bytes += value.length;
    reads++;
  }
  // 渐进输出:至少两次非空读(1s 分片锁 -frag_duration)
  expect(reads).toBeGreaterThanOrEqual(2);
  const head = Buffer.concat(chunks).toString('latin1');
  expect(head).toContain('ftyp');
  expect(head).toContain('soun');
  expect(head).not.toContain('vide');
  await reader.cancel();
}

test('5.1 声道白名单外源转码:aformat 布局 + frag 分片组合真实出流', async () => {
  const s = ensureSamples();
  server = await startServer({ port: 0 });
  await assertAudioStream(s.wav51, 'aac');
});

test('192kHz 白名单外源转码:-ar 96000 clamp 后正常出流', async () => {
  const s = ensureSamples();
  server = await startServer({ port: 0 });
  await assertAudioStream(s.wav192k, 'aac');
});

test('opus copy 端到端:-strict -2 remux 出流,头反映源编码', async () => {
  const s = ensureSamples();
  server = await startServer({ port: 0 });
  await assertAudioStream(s.opusOgg, 'opus');
});

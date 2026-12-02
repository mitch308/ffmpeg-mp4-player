// test/audio-stream-error.test.ts — 音频流全策略零字节失败的响应形态。
// 真实源难以确定性触发「probe 通过但 ffmpeg 全链失败」,以 mock session-manager 注入
// 立即失败路径,锁定服务端契约:200 空体会让前端建成 MediaSource 后静默卡死,
// 必须以 502 暴露给客户端恢复链(!resp.ok → handleStreamFailure → 终态错误)。
import { test, expect, vi } from 'vitest';
import { createApp } from '../src/server';

const fakeSession = {
  id: 'fake1',
  url: 'http://127.0.0.1:1/audio.mp3',
  probeResult: {
    kind: 'audio' as const,
    duration: 10, width: 0, height: 0,
    codec: 'mp3', pixFmt: '', profile: '', fps: 0,
    audio: { codec: 'mp3', channels: 2, sampleRate: 44100 },
    hasCover: false
  },
  caps: { encoder: 'libx264', mode: 'sw', label: '软件 libx264' },
  requestedQuality: 'origin' as const,
  requestedMode: 'auto' as const,
  audioCopyCodecs: ['aac', 'mp3', 'flac', 'opus'],
  chain: [{ label: 'copy', video: 'none' as const, encoder: null, hwDecode: null, decoder: null, audio: 'copy' as const }],
  chainIndex: 0,
  process: null,
  lastActivity: Date.now(),
  timeoutId: null
};

vi.mock('../src/lib/session-manager', () => ({
  createSession: vi.fn(async () => fakeSession),
  getSession: vi.fn(() => fakeSession),
  // 注入:启动即零字节报错(全策略链失败)
  startStream: vi.fn((_s: unknown, _st: number, _onData: unknown, onError: (e: Error) => void) => {
    setImmediate(() => onError(new Error('全链失败')));
    return { pid: 9999, kill() { /* no-op */ } };
  }),
  stopStream: vi.fn(),
  destroySession: vi.fn(),
  touchSession: vi.fn(),
  getSessionCount: vi.fn(() => 1),
  currentStrategy: vi.fn((s: typeof fakeSession) => s.chain[s.chainIndex])
}));

test('音频流零字节失败 → 502 JSON 错误,而非 200 空体', async () => {
  const app = createApp({ staticPlayer: false });
  const srv = await new Promise<import('http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const port = (srv.address() as import('net').AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${port}/api/sessions/fake1/stream?start=0`);
    expect(res.status).toBe(502);
    const body = await res.json() as { error?: string };
    expect(body.error).toBeTruthy();
    expect(res.headers.get('content-type')).not.toContain('audio/mp4');
  } finally {
    srv.close();
    srv.closeAllConnections?.();
  }
});

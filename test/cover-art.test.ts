// test/cover-art.test.ts — 内嵌封面提取（真实 ffmpeg）
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { getCoverArt } from '../src/lib/cover-art';
import { ensureSamples } from './helpers/samples';

test('提取 mp3 内嵌封面：jpeg 魔数开头', async () => {
  const s = ensureSamples();
  const buf = await getCoverArt(s.mp3Cover);
  assert.ok(buf, '应提取到封面');
  assert.ok(buf.length > 100);
  assert.strictEqual(buf[0], 0xff);
  assert.strictEqual(buf[1], 0xd8);
});

test('无封面 mp3 → null', async () => {
  const s = ensureSamples();
  assert.strictEqual(await getCoverArt(s.mp3NoCover), null);
});

test('同 url 连续两次调用返回相同内容（缓存命中）', async () => {
  const s = ensureSamples();
  const a = await getCoverArt(s.mp3Cover);
  const b = await getCoverArt(s.mp3Cover);
  assert.ok(a && b);
  assert.ok(a.equals(b));
});

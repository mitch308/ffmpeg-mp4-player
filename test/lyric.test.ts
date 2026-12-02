// test/lyric.test.ts — LRC 解析纯函数(对齐 etsme-h5 parseBaseLyric 语义)
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { parseLrc, findCurrentLyricIndex } from '../src/client/lyric';

test('parseLrc 标准形态:时间戳剥离、按时间排序', () => {
  const lines = parseLrc('[00:02.00]第二行\n[00:01.00]第一行');
  assert.strictEqual(lines.length, 2);
  assert.strictEqual(lines[0].timeSec, 1);
  assert.strictEqual(lines[0].text, '第一行');
  assert.strictEqual(lines[1].timeSec, 2);
  assert.strictEqual(lines[1].text, '第二行');
});

test('parseLrc 行内多时间戳拆成多行', () => {
  const lines = parseLrc('[00:01.00][00:05.00]重复句');
  assert.strictEqual(lines.length, 2);
  assert.strictEqual(lines[0].timeSec, 1);
  assert.strictEqual(lines[1].timeSec, 5);
  assert.strictEqual(lines[0].text, '重复句');
});

test('parseLrc 毫秒小数与 [mm:ss:xx] 百分秒形态', () => {
  const lines = parseLrc('[00:01.50]a\n[00:02:30]b');
  assert.strictEqual(lines[0].timeSec, 1.5);
  assert.strictEqual(lines[1].timeSec, 2.3);
});

test('parseLrc 无时间轴行与元数据行跳过,空文本返回空数组', () => {
  assert.deepStrictEqual(parseLrc('普通文本行\n[ti:歌名]\n[00:01.00]有轴行'), [
    { timeSec: 1, text: '有轴行' }
  ]);
  assert.deepStrictEqual(parseLrc(''), []);
});

test('findCurrentLyricIndex:最后一个 timeSec <= t 的行,前奏期为 -1', () => {
  const lines = parseLrc('[00:10.00]a\n[00:20.00]b\n[00:30.00]c');
  assert.strictEqual(findCurrentLyricIndex(lines, 0), -1);
  assert.strictEqual(findCurrentLyricIndex(lines, 9.99), -1);
  assert.strictEqual(findCurrentLyricIndex(lines, 10), 0);
  assert.strictEqual(findCurrentLyricIndex(lines, 25), 1);
  assert.strictEqual(findCurrentLyricIndex(lines, 999), 2);
});

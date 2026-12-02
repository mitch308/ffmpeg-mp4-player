// test/color-extract.test.ts — 封面主色提取纯函数（node 无 DOM，直接喂像素形状）
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { extractPrimaryColor } from '../src/client/color-extract';

/** 构造纯色像素图（RGBA） */
function solid(w: number, h: number, rgb: [number, number, number]): { data: Uint8ClampedArray; width: number; height: number } {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = rgb[0];
    data[i * 4 + 1] = rgb[1];
    data[i * 4 + 2] = rgb[2];
    data[i * 4 + 3] = 255;
  }
  return { data, width: w, height: h };
}

test('全红图 → 主色 r 显著大于 g/b', () => {
  const c = extractPrimaryColor(solid(64, 64, [255, 0, 0]));
  assert.ok(c, '应返回主色');
  assert.ok(c.r > 200 && c.g < 80 && c.b < 80, `r=${c.r} g=${c.g} b=${c.b}`);
});

test('全白与全黑混合 → 近白/近黑全被滤除，返回 null', () => {
  const img = solid(32, 16, [255, 255, 255]);
  const black = solid(32, 16, [0, 0, 0]);
  const data = new Uint8ClampedArray(img.data.length + black.data.length);
  data.set(img.data, 0);
  data.set(black.data, img.data.length);
  assert.strictEqual(extractPrimaryColor({ data, width: 32, height: 32 }), null);
});

test('2x2 空 data → null（无像素）', () => {
  assert.strictEqual(extractPrimaryColor({ data: new Uint8ClampedArray(0), width: 2, height: 2 }), null);
});

test('饱和蓝占多数 → 主色偏蓝', () => {
  const c = extractPrimaryColor(solid(64, 64, [30, 60, 220]));
  assert.ok(c, '应返回主色');
  assert.ok(c.b > 150 && c.b > c.r, `b=${c.b} r=${c.r}`);
});

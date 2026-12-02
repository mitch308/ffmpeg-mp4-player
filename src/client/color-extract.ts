// src/client/color-extract.ts — 封面主色提取（纯函数，node 可测：输入为 {data,width,height} 形状）。
// 思路与 etsme-h5 的 analyze 一致：下采样 → 滤除近白/近黑/低饱和 → 量化分桶取最大桶均值。
// 服务端不参与取色；无有效像素返回 null（无封面/纯灰图场景走中性背景）。

export interface Rgb { r: number; g: number; b: number; }

export interface PixelImage {
  data: Uint8ClampedArray | number[];
  width: number;
  height: number;
}

/** RGB 高 4bit 量化桶 key */
function bucketKey(r: number, g: number, b: number): number {
  return ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
}

export function extractPrimaryColor(img: PixelImage): Rgb | null {
  const { data, width, height } = img;
  const total = width * height;
  if (total <= 0 || data.length < total * 4) return null;

  // 步长采样：总采样控制在 ~2–4k 像素（canvas 已先缩到 64×64，这里再兜底大图）
  const step = Math.max(1, Math.floor(Math.sqrt(total / 2048)));

  // 分桶累计（4096 桶足够）
  const buckets = new Map<number, { n: number; r: number; g: number; b: number }>();

  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const i = (y * width + x) * 4;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const a = data[i + 3];
      if (a < 128) continue;                      // 透明像素跳过
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      if (max > 240 && max - min < 48) continue;   // 近白（高亮度且低饱和；饱和鲜色如纯红不算）
      if (max < 16) continue;                      // 近黑
      if (max - min < 24) continue;                // 低饱和（灰阶）
      const key = bucketKey(r, g, b);
      const acc = buckets.get(key);
      if (acc) {
        acc.n++; acc.r += r; acc.g += g; acc.b += b;
      } else {
        buckets.set(key, { n: 1, r, g, b });
      }
    }
  }

  let best: { n: number; r: number; g: number; b: number } | null = null;
  for (const acc of buckets.values()) {
    if (!best || acc.n > best.n) best = acc;
  }
  if (!best || best.n === 0) return null;
  return {
    r: Math.round(best.r / best.n),
    g: Math.round(best.g / best.n),
    b: Math.round(best.b / best.n)
  };
}

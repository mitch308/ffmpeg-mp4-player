// src/client/lyric.ts — LRC 歌词解析(纯函数,node 可测)。
// 解析语义对齐 etsme-h5 parseBaseLyric:按行拆分,行内多时间戳拆成多行,
// 时间戳形如 [mm:ss]、[mm:ss.xx]、[mm:ss:xx](毫秒制分数);无时间轴的行跳过。

export interface LyricLine {
  /** 行起始时间(秒) */
  timeSec: number;
  /** 歌词文本(已剥时间戳) */
  text: string;
}

const TIME_STAMP_RE = /\[\d*:\d*((\.|:)\d*)*\]/g;

/** 解析 LRC 文本为按时间排序的歌词行;无有效行返回空数组 */
export function parseLrc(text: string): LyricLine[] {
  const out: LyricLine[] = [];
  for (const raw of text.split('\n')) {
    const stamps = raw.match(TIME_STAMP_RE);
    if (!stamps) continue;
    const content = raw.replace(TIME_STAMP_RE, '').trim();
    for (const stamp of stamps) {
      const inner = stamp.slice(1, -1);
      const colon = inner.indexOf(':');
      if (colon < 0) continue;
      const min = Number(inner.slice(0, colon)) || 0;
      const rest = inner.slice(colon + 1);
      const secColon = rest.indexOf(':');
      let sec: number;
      if (secColon >= 0) {
        // [mm:ss:xx] 形态:第二段后的数字为百分秒
        sec = (Number(rest.slice(0, secColon)) || 0) + (Number('0.' + rest.slice(secColon + 1)) || 0);
      } else {
        sec = Number(rest) || 0;
      }
      out.push({ timeSec: min * 60 + sec, text: content });
    }
  }
  out.sort((a, b) => a.timeSec - b.timeSec);
  return out;
}

/** 二分查找当前播放时间对应的歌词行下标(最后一个 timeSec <= t 的行);无命中返回 -1 */
export function findCurrentLyricIndex(lines: LyricLine[], t: number): number {
  if (lines.length === 0 || t < lines[0].timeSec) return -1;
  let lo = 0;
  let hi = lines.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (lines[mid].timeSec <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

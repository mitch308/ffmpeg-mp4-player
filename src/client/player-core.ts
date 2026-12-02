// src/client/player-core.ts — MSE 播放核心：会话管理、fMP4 流式播放、精确 seek（重建 MediaSource）。
// 自 public/player.js 迁移：DOM 解耦为回调；流请求携带 quality/mode（画质档/解码模式）。
//
// 设计要点（沿袭原实现，勿改）：
// - 服务端固定输出 H.264 fMP4（frag_keyframe+empty_moov+default_base_moof），
//   SourceBuffer codec 恒取 H.264 候选 + AAC-LC。
// - 每次流请求触发服务端 kill 旧 ffmpeg 并从新位置重转码，时间线从 0 起算 →
//   seek/换档必须重建 MediaSource（timestampOffset 对齐原片位置）。
// - pumpReader 水位线（45s 暂停 / 15s 恢复）不能删：转码快于实时，无水位线会
//   撑爆 MSE 配额 → QuotaExceededError 静默丢 chunk → buffered 空洞永久卡死。
// - 流中断走自动恢复（同会话重连 → 连续失败达阈值/404 时重建会话，指数退避约 47s 窗口）：
//   长片瞬时网络抖动、后台服务重启均不应终局。
//
// 日志：经 client/logger.ts 双通道输出（console + 上报 /api/logs 服务端统一落盘），
// 统一前缀 [fmp4][player:<sessionId>]，与服务端日志按会话串联。

import { clientLog } from './logger';
import { recoveryDelayMs, REBUILD_AFTER_FAILURES, RECOVERY_LIMIT } from './recovery';
import { resolveQuotaAction, resolveParkTickAction, PARK_TICK_MS, PARK_STALL_MS, PENDING_HIGH, PENDING_LOW, PENDING_POLL_MS } from './quota';

export type QualityId = 'origin' | '720p' | '1080p' | '2k';
export type ModeId = 'auto' | 'hw' | 'sw';

export interface SessionMeta {
  sessionId: string;
  duration: number;
  width: number;
  height: number;
  codec: string;
  audioCodec: string | null;
  pixFmt: string;
  streamMode: string;
  encoder: string | null;
  qualities: QualityId[];
  hwAvailable: boolean;
  /** 会话类型：video 缺省（向后兼容旧响应）；audio = 音频会话 */
  kind?: 'video' | 'audio';
  /** 音频会话的实际输出编码（copy → 源编码；转码 → 'aac'），建 SourceBuffer 兜底用 */
  outputAudioCodec?: string | null;
}

export interface PlayerCoreCreateOptions {
  quality?: QualityId;
  mode?: ModeId;
  /** 读泵高水位（秒）：缓冲领先播放头超过该值暂停读取，默认 45 */
  readHighWaterSec?: number;
  /** 读泵低水位（秒）：缓冲领先回落到该值以下恢复读取，默认 15 */
  readLowWaterSec?: number;
  /** 会话类型：video（默认）| audio。audio 时请求体携带 audioCopyCodecs 协商 */
  kind?: 'video' | 'audio';
}

export interface PlayerCoreCallbacks {
  /** 过程性状态文案（seek/恢复/切换中） */
  onStatus?(msg: string): void;
  /** 终态错误（UI 展示后不可恢复） */
  onError?(msg: string): void;
  /** 加载态变化（true = 显示 loader） */
  onLoading?(loading: boolean): void;
  /** 自动播放被浏览器策略拒绝（音频页显示「点击起播」覆盖层；视频页无需订阅） */
  onPlayBlocked?(): void;
}

// 候选 codec：服务端输出恒为 H.264（直通保留源 profile/level，故候选覆盖高级别）；
// 音频存在时恒为 AAC-LC（mp4a.40.2）
const VIDEO_CODECS = [
  'avc1.42E01E', // Baseline 3.0
  'avc1.4d401e', // Main 3.0
  'avc1.640028', // High 4.0
  'avc1.640029', // High 4.1
  'avc1.640032', // High 5.0
  'avc1.640033'  // High 5.1
];

// 读泵默认水位线（秒），与 src/config.ts 的 DEFAULT_READ_*_WATER_SEC 保持一致
// （config.ts 含 Node 依赖不可跨端引入，两端数值勿单方面改动）
const DEFAULT_READ_HIGH_WATER_SEC = 45;
const DEFAULT_READ_LOW_WATER_SEC = 15;

function pickCodec(hasAudio: boolean): string {
  const suffix = hasAudio ? ',mp4a.40.2' : '';
  const fallback = 'video/mp4; codecs="' + VIDEO_CODECS[0] + suffix + '"';
  if (window.MediaSource && typeof MediaSource.isTypeSupported === 'function') {
    for (const c of VIDEO_CODECS) {
      const mime = 'video/mp4; codecs="' + c + suffix + '"';
      if (MediaSource.isTypeSupported(mime)) return mime;
    }
  }
  return fallback;
}

// 音频 copy 编码 → MSE mime 候选（建会话协商与 SourceBuffer mime 共用一张表）
export const AUDIO_COPY_MIMES = [
  { codec: 'aac', mime: 'audio/mp4; codecs="mp4a.40.2"' },
  { codec: 'mp3', mime: 'audio/mp4; codecs="mp3"' },
  { codec: 'flac', mime: 'audio/mp4; codecs="flac"' },
  { codec: 'opus', mime: 'audio/mp4; codecs="opus"' }
] as const;

/** 浏览器实际支持的 copy 编码子集（建会话协商请求体）；MSE 不可用时回退全量 */
function supportedAudioCopyCodecs(): string[] {
  if (window.MediaSource && typeof MediaSource.isTypeSupported === 'function') {
    return AUDIO_COPY_MIMES.filter(m => MediaSource.isTypeSupported(m.mime)).map(m => m.codec);
  }
  return AUDIO_COPY_MIMES.map(m => m.codec);
}

/** 按流响应头声明的输出编码选 SourceBuffer mime；失配时兜底 aac（append 报错走恢复链） */
function pickAudioMime(outCodec: string): string {
  const entry = AUDIO_COPY_MIMES.find(m => m.codec === outCodec);
  const candidate = entry ? entry.mime : AUDIO_COPY_MIMES[0].mime;
  if (window.MediaSource && typeof MediaSource.isTypeSupported === 'function' && MediaSource.isTypeSupported(candidate)) {
    return candidate;
  }
  clientLog.warn('player', `浏览器不支持 ${candidate}，兜底 aac mime`);
  return AUDIO_COPY_MIMES[0].mime;
}

function formatTime(s: number): string {
  if (!isFinite(s) || s < 0) s = 0;
  const pad = (n: number) => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  return pad(h) + ':' + pad(m) + ':' + pad(sec);
}

export class PlayerCore {
  readonly video: HTMLVideoElement;
  // 会话可因服务重启而重建（恢复路径），meta 非只读；sessionId 更新后 logTag 同步刷新
  meta: SessionMeta;
  quality: QualityId;
  mode: ModeId;

  private cb: PlayerCoreCallbacks;
  private sourceUrl: string;       // 原始源地址：服务重启后会话失效时重建会话用
  private gen = 0;                 // 代次令牌，使在途异步操作失效
  private logTag: string;          // 日志标签：player:<sessionId>
  private readHighWaterSec: number;
  private readLowWaterSec: number;
  private mediaSource: MediaSource | null = null;
  private sourceBuffer: SourceBuffer | null = null;
  private objectURL: string | null = null;
  private abortController: AbortController | null = null;
  private pendingBuffers: ArrayBuffer[] = [];
  private rebuilding = false;      // MediaSource 重建期间，抑制 seeking 处理
  private autoPlay = false;        // canplay 后是否自动续播
  private networkFailStreak = 0;   // 连续数据层失败次数（MSE 成功接受分片才清零）
  /** 上一次数据层失败的恢复点:用于检测「同一位置反复失败」的毒区循环 */
  private lastDataFailResumeAt: number | null = null;
  /** 待拨播放头(重建流数据就绪后应用,见 loadedmetadata 处理) */
  private pendingSeekStart?: number;
  // ===== 配额停泵状态机(见 docs/superpowers/specs/2026-12-02-core-stability-design.md) =====
  private quotaParked = false;       // 停泵中:appendBuffer 全部暂停,等驱逐窗口随播放头扩大
  private parkTimer: ReturnType<typeof setInterval> | null = null;
  private parkLastPosition = 0;      // 上次记录的播放头(撞墙逃生判据)
  private parkLastEvictions = 0;     // 上次记录的驱逐计数(驱逐成功也算进展)
  private parkLastProgressAt = 0;    // 最近一次进展时刻
  private quotaEvictions = 0;        // 压力期累计发起的驱逐次数(诊断与汇总用)
  private inQuotaPressure = false;   // 配额压力期:首条 warn 已直出,后续事件静默计数
  private quotaEvents = 0;           // 压力期配额事件计数
  private quotaParks = 0;            // 压力期停泵次数
  /** 延迟的 endOfStream 标志:停泵/队列未清空时置位,pumpBuffer 排空点补执行 */
  private eofPending = false;
  private destroyed = false;

  private constructor(
    sourceUrl: string,
    meta: SessionMeta,
    quality: QualityId,
    mode: ModeId,
    water: { readHighWaterSec: number; readLowWaterSec: number },
    cb: PlayerCoreCallbacks
  ) {
    this.sourceUrl = sourceUrl;
    this.meta = meta;
    this.quality = quality;
    this.mode = mode;
    this.cb = cb;
    this.logTag = 'player:' + meta.sessionId;
    // 水位线契约（勿删）：low 必须小于 high，非法配置整体回退默认值——
    // 没有水位线会撑爆 Chrome MSE 配额导致静默卡死（见 AGENTS.md 踩坑记录）
    const { readHighWaterSec: h, readLowWaterSec: l } = water;
    const valid = Number.isFinite(h) && Number.isFinite(l) && h > 0 && l > 0 && l < h;
    this.readHighWaterSec = valid ? h : DEFAULT_READ_HIGH_WATER_SEC;
    this.readLowWaterSec = valid ? l : DEFAULT_READ_LOW_WATER_SEC;
    this.video = document.createElement('video');
    this.video.preload = 'auto';
    this.bindVideoEvents();
    window.addEventListener('beforeunload', this.onBeforeUnload);
  }

  /** 创建会话（POST /api/sessions）并构造播放核心 */
  static async create(
    url: string,
    opts: PlayerCoreCreateOptions = {},
    cb: PlayerCoreCallbacks = {}
  ): Promise<PlayerCore> {
    const kind = opts.kind ?? 'video';
    const resp = await fetch('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url,
        quality: opts.quality ?? 'origin',
        mode: opts.mode ?? 'auto',
        // 音频会话携带浏览器实际支持的 copy 编码子集（能力协商，防白名单失配）
        ...(kind === 'audio' ? { audioCopyCodecs: supportedAudioCopyCodecs() } : {})
      })
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}) as { error?: string });
      throw new Error(err.error || 'HTTP ' + resp.status);
    }
    const meta = await resp.json() as SessionMeta;
    clientLog.info(
      'player:' + meta.sessionId,
      `会话创建 kind=${meta.kind ?? 'video'}` +
      (meta.kind === 'audio'
        ? ` codec=${meta.codec} output=${meta.outputAudioCodec ?? '?'} strategy=${meta.streamMode} duration=${meta.duration}s`
        : ` ${meta.width}x${meta.height} codec=${meta.codec}/${meta.pixFmt}` +
          ` audio=${meta.audioCodec ?? '无'} strategy=${meta.streamMode}(${meta.encoder ?? '-'})`) +
      ` quality=${opts.quality ?? 'origin'} mode=${opts.mode ?? 'auto'} duration=${meta.duration}s` +
      ` water=${opts.readHighWaterSec ?? DEFAULT_READ_HIGH_WATER_SEC}/${opts.readLowWaterSec ?? DEFAULT_READ_LOW_WATER_SEC}s`
    );
    return new PlayerCore(
      url,
      meta,
      opts.quality ?? 'origin',
      opts.mode ?? 'auto',
      { readHighWaterSec: opts.readHighWaterSec ?? DEFAULT_READ_HIGH_WATER_SEC, readLowWaterSec: opts.readLowWaterSec ?? DEFAULT_READ_LOW_WATER_SEC },
      cb
    );
  }

  // ===== 对 UI 暴露的动作 =====

  /** 从给定 start 秒建立 MediaSource 并拉流（首次加载入口） */
  start(startAt = 0, autoplay = true): void {
    this.autoPlay = autoplay;
    clientLog.info(this.logTag, `起播 start=${startAt}s autoplay=${autoplay}`);
    // 首次加载到 canplay 前显示 loading（与 seek/换档同路径；canplay 统一回调关闭）
    this.cb.onLoading?.(true);
    this.startStreamAt(startAt);
  }

  /** 用户 seek：写入 currentTime，由 seeking 监听判定缓冲内/外（外 → 重建流） */
  seek(t: number): void {
    this.video.currentTime = t;
  }

  /** 自动播放被浏览器策略拒绝后，由「点击起播」覆盖层调用 */
  retryPlay(): void {
    clientLog.info(this.logTag, '点击起播重试');
    const p = this.video.play();
    if (p && p.catch) p.catch(() => { /* 仍被拒绝：覆盖层保持展示 */ });
  }

  /** 切换画质档/解码模式：与 seek 同路径（杀流重建），从当前位置继续 */
  restartWith(quality: QualityId = this.quality, mode: ModeId = this.mode): void {
    const changed = quality !== this.quality || mode !== this.mode;
    this.quality = quality;
    this.mode = mode;
    if (!changed) return;
    const t = this.logicalPosition();
    const wasPlaying = !this.video.paused && !this.video.ended;
    clientLog.info(this.logTag, `切换画质/解码 quality=${quality} mode=${mode} 从 ${t}s 继续`);
    this.teardownMediaSource();
    this.autoPlay = wasPlaying;
    this.cb.onStatus?.('正在切换…');
    this.cb.onLoading?.(true);
    this.startStreamAt(t);
  }

  /** 销毁：断流 + 删除服务端会话 */
  async destroy(): Promise<void> {
    this.destroyed = true;
    clientLog.info(this.logTag, `销毁（播放位置 ${this.video.currentTime}s）`);
    window.removeEventListener('beforeunload', this.onBeforeUnload);
    this.teardownMediaSource();
    try {
      await fetch('/api/sessions/' + encodeURIComponent(this.meta.sessionId), { method: 'DELETE' });
    } catch { /* 忽略：服务端 5min 超时会兜底清理 */ }
  }

  // ===== 内部：MediaSource 生命周期 =====

  private teardownMediaSource(): void {
    this.gen++; // 使所有在途异步操作失效
    // 清待拨目标:新流若 start=0 则 attachSourceBuffer 不会重新置位,残留旧值
    // 会让 onSeeking 值匹配分支误吞用户 seek(logicalPosition 也随之失真)
    this.pendingSeekStart = undefined;
    this.eofPending = false;
    this.relieveQuotaPressure('销毁');
    this.stopPark(); // 停泵状态与定时器随流上下文销毁(新流重建后重新决策)
    if (this.abortController) {
      try { this.abortController.abort(); } catch { /* 已中止 */ }
      this.abortController = null;
    }
    this.pendingBuffers = [];
    this.sourceBuffer = null;
    if (this.mediaSource) {
      try {
        if (this.mediaSource.readyState === 'open') this.mediaSource.endOfStream();
      } catch { /* 已关闭 */ }
      this.mediaSource = null;
    }
    if (this.objectURL) {
      URL.revokeObjectURL(this.objectURL);
      this.objectURL = null;
    }
  }

  private startStreamAt(start: number): void {
    if (this.meta.kind === 'audio') {
      this.startAudioStreamAt(start);
      return;
    }
    const myGen = this.gen;
    const codec = pickCodec(!!this.meta.audioCodec);
    clientLog.info(this.logTag, `建流 start=${start}s codec=${codec}`);

    this.rebuilding = true;
    const ms = new MediaSource();
    this.mediaSource = ms;
    this.objectURL = URL.createObjectURL(ms);
    this.video.src = this.objectURL;
    this.video.load();

    const onOpen = (): void => {
      ms.removeEventListener('sourceopen', onOpen);
      if (myGen !== this.gen) return; // 已过期
      if (!this.attachSourceBuffer(ms, codec, start, myGen, '不支持的视频编码')) return;
      this.fetchStream(start, myGen);
    };
    ms.addEventListener('sourceopen', onOpen);
  }

  /**
   * 音频建流：先 fetch（响应头随首字节到达）→ 按头里的实际输出编码建 SourceBuffer →
   * 再泵 body。顺序与视频路径相反，是为了闭环「copy 零字节降级后 mime 失配」——
   * 头由服务端在首字节时按实际生效策略下发。泵读/水位线/恢复与视频路径共用。
   */
  private startAudioStreamAt(start: number): void {
    const myGen = this.gen;
    this.rebuilding = true;
    this.abortController = new AbortController();
    clientLog.info(this.logTag, `音频建流 start=${start}s`);
    const url = '/api/sessions/' + encodeURIComponent(this.meta.sessionId) +
      '/stream?start=' + encodeURIComponent(start) +
      '&quality=' + this.quality + '&mode=' + this.mode;

    fetch(url, { signal: this.abortController.signal })
      .then(resp => {
        if (myGen !== this.gen) return;
        if (!resp.ok) {
          clientLog.warn(this.logTag, `流请求失败: HTTP ${resp.status}，进入恢复流程`);
          this.handleStreamFailure(myGen, resp.status === 404);
          return;
        }
        if (!resp.body) { this.fail('浏览器不支持流式响应'); return; }
        const outCodec = resp.headers.get('x-fmp4-output-codec') || this.meta.outputAudioCodec || 'aac';
        const mime = pickAudioMime(outCodec);
        clientLog.info(this.logTag, `音频 SourceBuffer mime=${mime}（服务端输出 ${outCodec}）`);
        const ms = new MediaSource();
        this.mediaSource = ms;
        this.objectURL = URL.createObjectURL(ms);
        this.video.src = this.objectURL;
        this.video.load();
        const onOpen = (): void => {
          ms.removeEventListener('sourceopen', onOpen);
          if (myGen !== this.gen) return;
          if (!this.attachSourceBuffer(ms, mime, start, myGen, '不支持的音频编码')) return;
          this.pumpReader(resp.body!.getReader(), myGen);
        };
        ms.addEventListener('sourceopen', onOpen);
      })
      .catch((e: Error) => {
        if (myGen !== this.gen) return;
        if (e.name !== 'AbortError') this.handleStreamFailure(myGen);
      });
  }

  /**
   * 建 SourceBuffer 并挂泵读事件（视频/音频共用）。
   * 失败时记终态错误并返回 false。
   */
  private attachSourceBuffer(ms: MediaSource, mime: string, start: number, myGen: number, failPrefix: string): boolean {
    let sb: SourceBuffer;
    try {
      sb = ms.addSourceBuffer(mime);
    } catch (e) {
      this.fail(failPrefix + ': ' + (e as Error).message);
      return false;
    }
    this.sourceBuffer = sb;
    sb.mode = 'segments';      // 关键：seek/换档重建后新 ffmpeg 流的时间戳从 0 重新起算（-ss 重置了时间线），
    // 用 timestampOffset 偏移到原片位置，使 video.currentTime 恒反映原片真实位置。
    // 初始加载 start=0，offset=0 无副作用。
    try { sb.timestampOffset = start; } catch { /* 部分 SB 不支持 */ }
    // MediaSource 时长设为原片总时长，使进度条覆盖整片范围
    try { ms.duration = this.meta.duration; } catch { /* 忽略 */ }
    // 播放头拨动移至 loadedmetadata（见 bindVideoEvents）:数据就绪后再 seek,
    // 避免「拨动 → load() 重置 currentTime → 陈旧 seeking 事件被当作用户 seek 回 0s」的竞态
    if (start > 0) this.pendingSeekStart = start;
    sb.addEventListener('updateend', () => {
      // gen 守卫:seek/换流重建后,旧 SB 的在途 updateend 不得驱动新 SB 的 append
      // (旧事件触发时 this.sourceBuffer 已指向新 SB,旧事件撞新 SB 的 updating 态
      //  会抛 InvalidStateError 并连带误报「解码错误」终态)
      if (myGen !== this.gen) return;
      this.pumpBuffer();
    });
    sb.addEventListener('error', (e) => {
      if (myGen !== this.gen) return;
      const detail = (e.target as (EventTarget & { error?: { message?: string } }) | null)?.error?.message;
      // 数据层拒收(SB error)不再终态:与流中断同走恢复链(同会话重试 → 重建会话),
      // 恢复到上限才报终态。病态源文件 seek 重建偶发被 MSE 拒收,重试通常可成功
      clientLog.error(this.logTag, `SourceBuffer 错误${detail ? ': ' + detail : ''}，进入恢复流程`);
      if (this.autoPlay || !this.video.paused) this.autoPlay = true; // 保留播放意图
      this.handleStreamFailure(myGen, false, this.dataFailResumeAt());
    });
    return true;
  }

  private fetchStream(start: number, myGen: number): void {
    this.abortController = new AbortController();
    // 显式携带当前画质档/解码模式：服务端持久化到会话，
    // 断线自动恢复的重连请求不带参数也沿用（不会静默跳回原画质）
    const url = '/api/sessions/' + encodeURIComponent(this.meta.sessionId) +
      '/stream?start=' + encodeURIComponent(start) +
      '&quality=' + this.quality + '&mode=' + this.mode;

    fetch(url, { signal: this.abortController.signal })
      .then(resp => {
        if (myGen !== this.gen) return;
        if (!resp.ok) {
          // HTTP 错误也走恢复链：404 = 服务重启后会话失效（重建会话即可恢复播放），
          // 5xx = 服务端临时故障。此前直接终态 fail，服务一重启播放就报废
          clientLog.warn(this.logTag, `流请求失败: HTTP ${resp.status}，进入恢复流程`);
          this.handleStreamFailure(myGen, resp.status === 404);
          return;
        }
        if (!resp.body) { this.fail('浏览器不支持流式响应'); return; }
        return this.pumpReader(resp.body.getReader(), myGen);
      })
      .catch((e: Error) => {
        if (myGen !== this.gen) return;
        if (e.name !== 'AbortError') this.handleStreamFailure(myGen);
      });
  }

  // 流中断自动恢复：长片播放中瞬时网络抖动（切后台被系统切断、休眠唤醒等）不应终局。
  // 先同会话重连（服务端会话仍在）；连续失败达阈值或会话失效（服务重启，404）时
  // 用保留的 sourceUrl 重建会话，从当前播放位置继续。指数退避，覆盖服务重启窗口
  private handleStreamFailure(myGen: number, sessionGone = false, resumeAtOverride?: number): void {
    if (myGen !== this.gen) return; // 已有新流接管（如用户 seek）
    if (this.networkFailStreak >= RECOVERY_LIMIT) {
      this.fail('流中断且自动恢复失败，请重新加载');
      return;
    }
    this.networkFailStreak++;
    const resumeAt = resumeAtOverride ?? this.logicalPosition();
    // 播放意图:元素在播,或已有待消费的自动播放意图(seek 重建路径)——恢复后都应续播
    const wasPlaying = this.autoPlay || (!this.video.paused && !this.video.ended);
    const rebuild = sessionGone || this.networkFailStreak >= REBUILD_AFTER_FAILURES;
    const delay = recoveryDelayMs(this.networkFailStreak);
    clientLog.warn(
      this.logTag,
      `流中断，第 ${this.networkFailStreak}/${RECOVERY_LIMIT} 次恢复` +
      `（${rebuild ? '重建会话' : '同会话重连'}，${delay}ms 后），从 ${resumeAt}s 继续`
    );
    // 恢复期间不向 UI 推状态文案,仅显示 loading 样式
    this.cb.onLoading?.(true);
    setTimeout(() => {
      if (myGen !== this.gen) return; // 期间发生了 seek/重建
      if (!rebuild) {
        this.teardownMediaSource();
        this.autoPlay = wasPlaying;
        this.startStreamAt(resumeAt);
        return;
      }
      this.rebuildSession(myGen, resumeAt, wasPlaying).catch((e: Error) => {
        if (myGen !== this.gen) return;
        clientLog.warn(this.logTag, `会话重建失败: ${e.message}`);
        this.handleStreamFailure(myGen); // 递归：沿退避节奏重试
      });
    }, delay);
  }

  /** 用原始源地址重建会话并从断点继续（服务重启/会话失效恢复路径） */
  private async rebuildSession(
    myGen: number,
    resumeAt: number,
    wasPlaying: boolean
  ): Promise<void> {
    const resp = await fetch('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: this.sourceUrl,
        quality: this.quality,
        mode: this.mode,
        // 音频会话重建必须重新协商，否则新会话白名单恢复全量
        ...(this.meta.kind === 'audio' ? { audioCopyCodecs: supportedAudioCopyCodecs() } : {})
      })
    });
    if (myGen !== this.gen) return;
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}) as { error?: string });
      throw new Error(err.error || 'HTTP ' + resp.status);
    }
    const meta = await resp.json() as SessionMeta;
    clientLog.info('player:' + meta.sessionId, `会话重建成功，从 ${resumeAt}s 恢复播放`);
    this.meta = meta;
    this.logTag = 'player:' + meta.sessionId;
    this.teardownMediaSource();
    this.autoPlay = wasPlaying;
    this.startStreamAt(resumeAt);
  }

  private pumpReader(reader: ReadableStreamDefaultReader<Uint8Array>, myGen: number): void {
    // 水位线：缓冲领先播放头过多时暂停读取。TCP 背压沿浏览器→Node→ffmpeg stdout
    // 传导，ffmpeg 阻塞在写出上，全链路不再堆积。没有它 4x 实时的转码速度会
    // 撑爆 Chrome MSE 配额（约 150MB），之后 QuotaExceededError 静默丢 chunk，
    // buffered 出现空洞，播放头撞洞后永久卡死。
    // 数值可由服务端 /api/player-config 与 URL 参数配置（见 PlayerCoreCreateOptions）
    const READ_HIGH_WATER = this.readHighWaterSec; // 领先播放头超过该秒数 → 暂停读取
    const READ_LOW_WATER = this.readLowWaterSec;   // 领先回落到该秒数以下 → 恢复读取

    const bufferedAhead = (): number => {
      const b = this.video.buffered;
      if (!b) return 0;
      for (let i = 0; i < b.length; i++) {
        if (this.video.currentTime >= b.start(i) && this.video.currentTime <= b.end(i)) {
          return b.end(i) - this.video.currentTime;
        }
      }
      return 0;
    };

    const step = (): void => {
      if (myGen !== this.gen) return;
      if (this.pendingBuffers.length > PENDING_HIGH) {
        // 队列积压(配额停泵等):读泵停车等排空——纯背压不丢数据,与秒级水位线同性质。
        // 正常文件 pending 常态 ~1 个分片,此分支零触达;gen 失配后轮询链自动断裂
        const onResume = (): void => {
          if (myGen !== this.gen) return;
          if (this.pendingBuffers.length > PENDING_LOW) {
            setTimeout(onResume, PENDING_POLL_MS);
            return;
          }
          step();
        };
        setTimeout(onResume, PENDING_POLL_MS);
        return;
      }
      if (bufferedAhead() > READ_HIGH_WATER) {
        // 停靠：等播放消耗。timeupdate 仅在播放时触发，暂停时停靠是正确行为；
        // seek/换流会 gen++，监听器自行退役
        const onCheck = (): void => {
          if (myGen !== this.gen) {
            this.video.removeEventListener('timeupdate', onCheck);
            return;
          }
          if (bufferedAhead() <= READ_LOW_WATER) {
            this.video.removeEventListener('timeupdate', onCheck);
            step();
          }
        };
        this.video.addEventListener('timeupdate', onCheck);
        return;
      }
      reader.read().then(res => {
        if (myGen !== this.gen) return;
        if (res.done) {
          // 流自然结束:结束当前 MediaSource。停泵中/队列未清空时推迟(eofPending)——
          // ended 态下 remove/appendBuffer 全部抛 InvalidStateError,会掐断病态文件的
          // 涓流恢复;正常文件到达 EOF 时队列通常已排空,走立即执行路径(行为不变)
          const ms = this.mediaSource;
          if (ms && ms.readyState === 'open' && this.sourceBuffer && !this.sourceBuffer.updating
              && this.pendingBuffers.length === 0 && !this.quotaParked) {
            try { ms.endOfStream(); } catch { /* 已结束 */ }
          } else {
            this.eofPending = true;
          }
          return;
        }
        // 拷贝一份再入队（reader 复用底层缓冲的风险规避）
        this.enqueueBuffer(res.value.slice().buffer);
        step();
      }).catch((e: Error) => {
        if (myGen !== this.gen) return;
        if (e.name !== 'AbortError') this.handleStreamFailure(myGen);
      });
    };
    step();
  }

  // SourceBuffer 追加（带队列，避免 updating 时冲突）
  private enqueueBuffer(data: ArrayBuffer): void {
    if (!this.sourceBuffer) return;
    this.pendingBuffers.push(data);
    this.pumpBuffer();
  }

  private pumpBuffer(): void {
    const sb = this.sourceBuffer;
    if (!sb || this.quotaParked) return; // 停泵期:分片留队头,park 定时器唤醒后恢复
    if (sb.updating || this.pendingBuffers.length === 0) {
      this.relieveQuotaPressure('缓解'); // 队列排空点:压力期自然结束的汇总时机
      this.flushEofPending(); // 队列排空点:补执行延迟的 endOfStream
      return;
    }
    const next = this.pendingBuffers.shift()!;
    try {
      sb.appendBuffer(next);
      // 分片被 MSE 接受才算恢复链路健康:数据层失败(如坏时间戳分片被拒)不得清零计数,
      // 否则「失败→恢复→新流→再失败」会形成无限循环;同时清空毒区循环记忆
      this.networkFailStreak = 0;
      this.lastDataFailResumeAt = null;
    } catch (e) {
      if ((e as Error).name === 'QuotaExceededError') {
        // 配额自救(禁止丢分片,见 quota.ts 头注释):分片无条件放回队头,
        // 按纯函数决策驱逐旧缓冲 / 停泵等播放推进 / 走恢复链
        this.pendingBuffers.unshift(next);
        const removeEnd = Math.max(0, this.logicalPosition() - 20);
        const action = resolveQuotaAction({
          bufferedStart: sb.buffered.length > 0 ? sb.buffered.start(0) : null,
          removeEnd
        });
        if (action === 'remove') {
          this.noteQuotaEvent(removeEnd);
          // 单周期驱逐:先解除停泵再发起——驱逐完成的 updateend 会触发 pumpBuffer
          // 自动重试 append;sb.updating 守卫挡住在途 remove,不会形成 remove 连环
          this.quotaEvictions++;
          this.stopPark();
          try { sb.remove(sb.buffered.start(0), removeEnd); }
          catch { this.enterPark(); } // remove 同步抛错(updating 竞态):停泵,不丢分片
        } else if (action === 'park') {
          this.noteQuotaEvent(removeEnd);
          this.enterPark(); // 无可驱逐范围:停泵等播放头推进,纯暂停不丢数据
        } else {
          // 'recover':buffered 为空,驱逐与停泵都无意义,走有界恢复链
          this.noteQuotaEvent(removeEnd);
          this.relieveQuotaPressure('恢复');
          this.stopPark();
          this.handleStreamFailure(this.gen, false, this.logicalPosition());
        }
        return;
      }
      // MS 已结束/关闭:泵入位置进入了无法追加的坏数据区(源时间戳损坏等)。
      // 从失败点决策恢复(跳过坏数据区),streak 仅在成功 append 后清零,
      // 保证坏区反复出现时有界并最终可终态
      if (!this.mediaSource || this.mediaSource.readyState !== 'open') {
        const skipTo = this.dataFailResumeAt();
        clientLog.warn(
          this.logTag,
          `appendBuffer 失败（${(e as Error).name}，MS ${this.mediaSource?.readyState}），` +
          `跳过坏数据区，从 ${formatTime(skipTo)} 继续`
        );
        this.teardownMediaSource();
        this.handleStreamFailure(this.gen, false, skipTo);
        return;
      }
      // 其他 append 错误此前完全静默（排查"播放失败但无日志"的盲区），至少记下错误名
      // 附诊断:MS readyState / SB updating / 队列积压,定位跨重建竞态
      clientLog.warn(
        this.logTag,
        `appendBuffer 失败（${(e as Error).name}）ms=${this.mediaSource?.readyState} ` +
        `updating=${sb.updating} pending=${this.pendingBuffers.length} 丢弃该分片`
      );
      this.pumpBuffer(); // 其他错误：丢弃当前分片，继续排空
    }
  }

  // ===== 配额停泵状态机 =====

  /** 延迟的 endOfStream:队列排空且 SB 空闲时补执行(置位点见 pumpReader done 分支) */
  private flushEofPending(): void {
    if (!this.eofPending) return;
    const ms = this.mediaSource;
    if (!ms || ms.readyState !== 'open') {
      this.eofPending = false; // 流上下文已死/已结束,无事可做
      return;
    }
    if (this.sourceBuffer && !this.sourceBuffer.updating && this.pendingBuffers.length === 0) {
      this.eofPending = false;
      try { ms.endOfStream(); } catch { /* 已结束 */ }
    }
  }

  /** 进入停泵:无可驱逐范围,等播放头推进扩大驱逐窗口(TCP 背压沿链路传导,ffmpeg 上游暂停) */
  private enterPark(): void {
    if (this.quotaParked) return;
    const myGen = this.gen;
    this.quotaParked = true;
    this.quotaParks++;
    this.parkLastPosition = this.video.currentTime;
    this.parkLastEvictions = this.quotaEvictions;
    this.parkLastProgressAt = Date.now();
    // 定时器是恒定唤醒源:暂停态没有 timeupdate,不能靠播放事件恢复
    this.parkTimer = setInterval(() => this.parkTick(myGen), PARK_TICK_MS);
  }

  /** 停泵周期检查:恢复驱逐 / 撞墙逃生 */
  private parkTick(myGen: number): void {
    if (myGen !== this.gen) { this.stopParkTimer(); return; }
    const sb = this.sourceBuffer;
    const t = this.video.currentTime;
    const moved = t - this.parkLastPosition > 0.5;
    const evicted = this.quotaEvictions !== this.parkLastEvictions;
    const stalledMs = Date.now() - this.parkLastProgressAt;
    const action = resolveParkTickAction({ moved, evicted, stalledMs });
    if (action === 'continue') {
      this.parkLastPosition = t;
      this.parkLastEvictions = this.quotaEvictions;
      this.parkLastProgressAt = Date.now();
    } else if (action === 'escape') {
      // 撞墙逃生:播放头冻结且久无驱逐,继续等是静默挂死 → 走有界恢复链
      clientLog.warn(this.logTag, `配额停泵 ${PARK_STALL_MS}ms 无进展（播放头 ${formatTime(t)}），走恢复链`);
      this.stopPark();
      this.handleStreamFailure(myGen, false, this.logicalPosition());
      return;
    }
    // 'try-evict':驱逐窗口随播放头扩大——一旦可驱逐,解除停泵并发起一次 remove
    // (其 updateend 触发 pumpBuffer 自动续流;sb.updating 守卫挡住在途操作)
    const removeEnd = Math.max(0, this.logicalPosition() - 20);
    if (sb && !sb.updating && sb.buffered.length > 0 && sb.buffered.start(0) < removeEnd) {
      const start0 = sb.buffered.start(0);
      this.quotaEvictions++;
      this.stopPark();
      try { sb.remove(start0, removeEnd); }
      catch { this.enterPark(); }
    }
  }

  private stopParkTimer(): void {
    if (this.parkTimer !== null) {
      clearInterval(this.parkTimer);
      this.parkTimer = null;
    }
  }

  /** 解除停泵:恢复 appendBuffer 排空队列 */
  private stopPark(): void {
    this.quotaParked = false;
    this.stopParkTimer();
  }

  // ===== 配额日志降噪 =====

  /** 配额事件记账:压力期首条 warn 直出(含驱逐窗口诊断),后续静默计数 */
  private noteQuotaEvent(removeEnd: number): void {
    if (!this.inQuotaPressure) {
      this.inQuotaPressure = true;
      this.quotaEvents = 0;
      this.quotaParks = 0;
      this.quotaEvictions = 0;
      clientLog.warn(this.logTag, `MSE 配额压力开始，移除 ${removeEnd}s 前缓冲自救`);
    }
    this.quotaEvents++;
  }

  /** 压力期汇总(缓解/恢复/终态/销毁四个有界时机触发),非压力期为无副作用空操作 */
  private relieveQuotaPressure(reason: string): void {
    if (!this.inQuotaPressure) return;
    this.inQuotaPressure = false;
    clientLog.info(
      this.logTag,
      `配额压力${reason}：期间事件 ${this.quotaEvents} 次，驱逐 ${this.quotaEvictions} 次，停泵 ${this.quotaParks} 次`
    );
  }

  // ===== 内部：video 元素事件 =====

  private isBufferedAt(t: number): boolean {
    const b = this.video.buffered;
    if (!b || b.length === 0) return false;
    for (let i = 0; i < b.length; i++) {
      if (t >= b.start(i) && t <= b.end(i)) return true;
    }
    return false;
  }

  private onSeeking = (): void => {
    if (this.rebuilding) return;           // src 变更期间忽略
    const t = this.video.currentTime;
    // 值匹配自拨识别:程序化拨头(重建流数据就绪后对齐时间线,见 loadedmetadata)触发的
    // seeking 事件目标必为 pendingSeekStart。用值匹配替代布尔标志——标志可能被窗口内
    // 其他 seeking 事件误消费,真实自拨反被当作用户 seek 而误重建(0s-seek 竞态路径之一)。
    // 此处只跳过重建处理,不消费 pendingSeekStart——消费在 seeked(拨头完成)时做,
    // 避免重建窗口内杂散 seeked(位置 0)提前消费 autoPlay(实测尾部 seek 冻结在落点)
    if (this.pendingSeekStart !== undefined && Math.abs(t - this.pendingSeekStart) < 0.25) return;
    if (this.isBufferedAt(t)) {
      // 已缓冲，交给原生播放。此处 seek(用户点击已缓冲区/waiting 跳段)取代了在途拨头
      // 目标时,旧目标本就永远不会落地——须消费 pendingSeekStart,防 logicalPosition
      // 钉死旧值(残留会让后续恢复/换档/逃生从旧位置重建,用户可感知回跳)
      this.pendingSeekStart = undefined;
      return;
    }
    // 真正拖到未缓冲区域（无论前后向）→ 结束当前 ffmpeg、从 t 精确 seek 重新转码
    clientLog.info(this.logTag, `拖动 seek 到 ${t}s（缓冲区外，重建流）`);
    this.cb.onStatus?.('精确 seek 到 ' + formatTime(t) + ' …');
    this.cb.onLoading?.(true);
    this.teardownMediaSource();
    this.autoPlay = true;
    this.startStreamAt(t);
  };

  /**
   * 逻辑播放位:重建窗口内 video.load() 会把 currentTime 重置为 0,
   * 此期间发生的数据层失败/配额决策若直接读 currentTime 会拿到被污染的 0,
   * 导致恢复点/换档位置落到片头(实测:尾部 seek 后流被重建到 0s)。
   * 以待拨目标 pendingSeekStart 为准,无待拨时才信任 currentTime。
   */
  private logicalPosition(): number {
    return this.pendingSeekStart ?? this.video.currentTime;
  }

  /**
   * 数据层失败(MSE 拒收/元素错误)的恢复点决策:
   * - 首次失败:从播放头恢复(保住用户收听位置)
   * - 同一位置附近(±2s)反复失败:判定毒区,跳过已缓冲末端续播(有界,不无限循环)
   * MSE 成功接受分片时清零记忆。
   */
  private dataFailResumeAt(): number {
    const candidate = this.logicalPosition();
    const b = this.video.buffered;
    const frontier = b.length > 0 ? b.end(b.length - 1) + 0.1 : candidate + 0.1;
    if (this.lastDataFailResumeAt !== null && Math.abs(candidate - this.lastDataFailResumeAt) < 2) {
      clientLog.warn(this.logTag, `同一位置反复数据失败（${candidate.toFixed(1)}s），跳过坏数据区`);
      this.lastDataFailResumeAt = null;
      return frontier;
    }
    this.lastDataFailResumeAt = candidate;
    return candidate;
  }

  private bindVideoEvents(): void {
    this.video.addEventListener('seeking', this.onSeeking);

    // 防御：播放头撞进 buffered 空洞（如历史丢 chunk 造成）时跳到下一段起点。
    // 若是无数据可播（直播边缘/转码跟不上），前方没有 range，不会触发误跳
    this.video.addEventListener('waiting', () => {
      if (this.video.seeking || this.rebuilding) return;
      const t = this.video.currentTime;
      const b = this.video.buffered;
      for (let i = 0; i < b.length; i++) {
        if (b.start(i) > t) {
          this.video.currentTime = b.start(i);
          return;
        }
      }
    });

    this.video.addEventListener('loadedmetadata', () => {
      this.rebuilding = false; // src 重建窗口结束
      // 重建流时间线对齐:init 数据就绪后拨播放头到 start 位置。
      // 必须在此处(MSE 已接受 init)拨动——load() 会重置 currentTime,
      // 在此之前拨动会与重置竞态。触发的 seeking 事件由 onSeeking 值匹配识别,
      // 故此处不读清 pendingSeekStart(清理责任在 onSeeking 的消费点)
      const start = this.pendingSeekStart;
      if (start !== undefined && start > 0) {
        try {
          this.video.currentTime = start;
        } catch { /* 元素未就绪:pendingSeekStart 留存,logicalPosition 语义仍正确 */ }
      }
    });

    this.video.addEventListener('canplay', () => {
      this.cb.onLoading?.(false);
      this.cb.onStatus?.('');
      // 拨头未落地时不消费 autoPlay:此时元素位置还是 0(被 load() 重置),在此 play()
      // 会在错误位置起播、随后被拨头重置打断(实测尾部 seek 冻结在落点,paused 且无第二次
      // play)。守卫须同时覆盖 rebuilding:teardown(清 pendingSeekStart)到 sourceopen
      // (重新置位)的窗口内它短暂为 undefined,而旧媒体翻腾出的 canplay 恰在该窗口触发。
      // seek 完成后 readyState 重新评估会再次触发 canplay(或由 seeked 处理器补播)
      if (this.rebuilding || this.pendingSeekStart !== undefined) return;
      if (this.autoPlay) {
        this.autoPlay = false;
        const p = this.video.play();
        if (p && p.catch) p.catch(() => {
          // 自动播放被浏览器策略拒绝：音频页显示「点击起播」覆盖层（视频页不订阅，行为不变）
          this.cb.onPlayBlocked?.();
        });
      }
    });

    this.video.addEventListener('seeked', () => {
      const t = this.video.currentTime;
      // 拨头完成(值匹配):消费 pendingSeekStart + 补播。canplay 若在拨头前(位置 0 的
      // 就绪态)已触发过会被守卫跳过,且 seeked 后 readyState 已是 4 不会再触发 canplay,
      // 故补播必须挂在此处;与 canplay 消费互斥(autoPlay 标志幂等)
      if (this.pendingSeekStart !== undefined && Math.abs(t - this.pendingSeekStart) < 0.25) {
        this.pendingSeekStart = undefined;
        if (this.autoPlay && !this.destroyed && this.video.paused) {
          this.autoPlay = false;
          const p = this.video.play();
          if (p && p.catch) p.catch(() => this.cb.onPlayBlocked?.());
        }
        return;
      }
      // 杂散 seeked(位置不匹配,如 load() 复位产生的 @0):不消费不补播。
      // pendingSeekStart 的残留由 isBufferedAt 分支(buffered 内 seek 取代拨头)与
      // teardownMediaSource 兜底清理
      if (this.pendingSeekStart !== undefined) return;
    });

    this.video.addEventListener('error', () => {
      if (this.destroyed) return;
      // 重建窗口内旧源撤除属预期,不算错误;其余元素级错误(如病态数据解码失败)
      // 与流中断同走恢复链,不再直接终态
      if (this.rebuilding) return;
      clientLog.error(this.logTag, '媒体元素错误，进入恢复流程');
      this.handleStreamFailure(this.gen, false, this.dataFailResumeAt());
    });
  }

  private fail(msg: string): void {
    this.relieveQuotaPressure('终态');
    clientLog.error(this.logTag, msg);
    this.cb.onLoading?.(false);
    this.cb.onError?.(msg);
  }

  private onBeforeUnload = (): void => {
    this.teardownMediaSource();
    try {
      fetch('/api/sessions/' + encodeURIComponent(this.meta.sessionId), {
        method: 'DELETE',
        keepalive: true
      });
    } catch { /* 卸载期尽力而为 */ }
  };
}

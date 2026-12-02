// src/client/quota.ts — MSE 配额超限处置决策(纯函数,无 DOM 依赖,可 node 端单测)
//
// 背景(见 docs/superpowers/specs/2026-12-02-core-stability-design.md):
// 旧实现配额超限时「连环 remove + 无可驱逐时静默丢分片」——丢分片制造 buffered 空洞,
// 是后续卡死/SB error 的种子。本模块把处置收敛为三态,配额分支禁止任何丢分片语义。
//
// 三态语义:
// - 'remove':  首段缓冲起点在驱逐窗口(播放头前 20s)之前,可安全驱逐旧数据释放配额
// - 'park':    无可驱逐范围 → 停泵等播放头推进(驱逐窗口随播放头扩大),纯暂停不丢数据
// - 'recover': buffered 为空(连一个字节都没被接受)→ 驱逐与停泵都无意义,走恢复链

/** 配额处置动作:remove=驱逐旧缓冲后重试;park=停泵等播放推进;recover=走恢复链 */
export type QuotaAction = 'remove' | 'park' | 'recover';

export interface QuotaContext {
  /** 首段缓冲起点;null = buffered 为空(无法驱逐,驱逐窗口也不会扩大) */
  bufferedStart: number | null;
  /** 驱逐上界(逻辑播放位 - 20s);早于该点的已缓冲数据视为可驱逐 */
  removeEnd: number;
}

/** 配额超限时决策处置动作 */
export function resolveQuotaAction(ctx: QuotaContext): QuotaAction {
  if (ctx.bufferedStart === null) return 'recover';
  return ctx.bufferedStart < ctx.removeEnd ? 'remove' : 'park';
}

// ===== 停泵与读泵节奏常量(集中一处便于调参,数值出处见 spec「评审定案」节) =====

/** park 定时器周期(ms):每 tick 重估驱逐窗口/检查撞墙逃生 */
export const PARK_TICK_MS = 1000;
/** park 无进展逃生阈值(ms):播放头冻结且无成功驱逐超过该时长 → 走恢复链,杜绝静默挂死 */
export const PARK_STALL_MS = 5000;
/** 读泵停车阈值:pending 队列分片数超过该值暂停读取(纯背压,不丢数据) */
export const PENDING_HIGH = 128;
/** 读泵恢复阈值:队列回落到该值以下恢复读取 */
export const PENDING_LOW = 64;
/** 读泵停车后的轮询周期(ms):链式 setTimeout,gen 失配自动断链 */
export const PENDING_POLL_MS = 200;

// ===== park 撞墙逃生判定(停泵安全网,提纯便于单测) =====

export interface ParkTickInput {
  /** 播放头自上次检查起推进 >0.5s(涓流自平衡的证据) */
  moved: boolean;
  /** 自上次检查起有新驱逐成功 */
  evicted: boolean;
  /** 距最近一次进展的时长(ms) */
  stalledMs: number;
}

export type ParkTickAction = 'continue' | 'escape' | 'try-evict';

/**
 * park 定时器 tick 的处置决策:
 * - 'continue': 有进展(播放头推进/驱逐成功)——刷新进展时刻即可
 * - 'escape': 无进展且停滞超阈值——播放头已冻结且永无可驱逐,继续等是静默挂死,走恢复链
 * - 'try-evict': 无进展但未超时——试探驱逐窗口是否随播放头扩大(可驱逐则解除停泵续流)
 */
export function resolveParkTickAction(input: ParkTickInput): ParkTickAction {
  if (input.moved || input.evicted) return 'continue';
  if (input.stalledMs > PARK_STALL_MS) return 'escape';
  return 'try-evict';
}

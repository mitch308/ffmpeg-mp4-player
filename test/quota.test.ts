// test/quota.test.ts — 配额超限处置决策(纯函数)
import { describe, test, expect } from 'vitest';
import {
  resolveQuotaAction, resolveParkTickAction,
  PARK_TICK_MS, PARK_STALL_MS, PENDING_HIGH, PENDING_LOW, PENDING_POLL_MS
} from '../src/client/quota';

describe('配额处置决策', () => {
  test('可驱逐:bufferedStart < removeEnd → remove', () => {
    expect(resolveQuotaAction({ bufferedStart: 0, removeEnd: 25.6 })).toBe('remove');
  });

  test('无可驱逐:bufferedStart >= removeEnd → park(含恰好相等边界)', () => {
    expect(resolveQuotaAction({ bufferedStart: 25.6, removeEnd: 25.6 })).toBe('park');
    expect(resolveQuotaAction({ bufferedStart: 30, removeEnd: 25.6 })).toBe('park');
  });

  test('空缓冲:bufferedStart null → recover(不 park 死等)', () => {
    expect(resolveQuotaAction({ bufferedStart: null, removeEnd: 25.6 })).toBe('recover');
  });

  test('节奏常量与设计一致', () => {
    expect(PARK_TICK_MS).toBe(1000);
    expect(PARK_STALL_MS).toBe(5000);
    expect(PENDING_HIGH).toBe(128);
    expect(PENDING_LOW).toBe(64);
    expect(PENDING_POLL_MS).toBe(200);
  });
});

describe('park 撞墙逃生判定(停泵安全网)', () => {
  test('播放头推进或有新驱逐 = 有进展 → continue(刷新进展时刻)', () => {
    expect(resolveParkTickAction({ moved: true, evicted: false, stalledMs: 0 })).toBe('continue');
    expect(resolveParkTickAction({ moved: false, evicted: true, stalledMs: 9999 })).toBe('continue');
  });

  test('无进展且停滞超阈值 → escape(走恢复链,杜绝静默挂死)', () => {
    expect(resolveParkTickAction({ moved: false, evicted: false, stalledMs: 5001 })).toBe('escape');
    expect(resolveParkTickAction({ moved: false, evicted: false, stalledMs: 60000 })).toBe('escape');
  });

  test('无进展但未超阈值 → try-evict(试探驱逐窗口是否随播放头扩大)', () => {
    expect(resolveParkTickAction({ moved: false, evicted: false, stalledMs: 0 })).toBe('try-evict');
  });

  test('停滞恰等于阈值不逃生(严格大于才 escape)', () => {
    expect(resolveParkTickAction({ moved: false, evicted: false, stalledMs: 5000 })).toBe('try-evict');
  });
});


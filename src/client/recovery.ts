// src/client/recovery.ts — 流恢复参数（纯逻辑，无 DOM 依赖，可 node 端单测）
//
// 恢复策略：流中断/数据层拒收后先简单重连（瞬时问题；服务端会话仍在），连续失败计数
// 达 3 即终态（最多 2 次恢复动作：第 1 次同会话重连，第 2 次起重建会话），重试延迟
// 1s/2s（指数退避）；收到数据即清零计数。

export const RECOVERY_LIMIT = 3;
/** 连续失败达到该次数后，恢复动作升级为重建会话（而非同会话重连） */
export const REBUILD_AFTER_FAILURES = 2;

/** 第 streak 次恢复的重试延迟（毫秒）：1s/2s/4s/8s…封顶 8s */
export function recoveryDelayMs(streak: number): number {
  return Math.min(1000 * Math.pow(2, Math.max(0, streak - 1)), 8000);
}

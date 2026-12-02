# Core 稳定性专项实施计划(配额抖动 + 0s-seek 竞态)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 配额超限从「丢分片/连环 remove」改为「驱逐→停泵→逃生」的有界自愈,并根治 0s-seek 竞态(逻辑播放位 + 值匹配自拨),正常文件零回归。

**Architecture:** 决策逻辑抽纯函数模块 `src/client/quota.ts`(可 vitest 单测),`player-core.ts` 只做接线:配额分支按 `resolveQuotaAction` 三分(remove/park/recover),park 带定时器唤醒与 5s 无进展逃生;EOF 延迟到队列排空;读泵加条数阈值停车;自拨头识别改值匹配。行为级验证依赖既有全量回归 + 无头复现(DOM/MSE 无法单测)。

**Tech Stack:** TypeScript(无框架)、vitest、Chrome MSE(验证用,无新增依赖)。

**Spec:** `docs/superpowers/specs/2026-12-02-core-stability-design.md`(含「评审定案」节,参数出处全在彼处)

## Global Constraints

- 注释、日志、测试名全中文(项目惯例)
- 不新增任何依赖(运行时与 devDependency 均);损坏样本与临时复现脚本不入库
- `RECOVERY_LIMIT=3`、退避 1s/2s、水位线 45/15s、驱逐边界「播放头前 20s」全部不动
- 配额分支不得残留任何丢分片语义(反面目标)
- 视频路径零回归:`npm test` 全绿(210+ 用例)是每个任务的硬性门槛
- 每个任务结束:`npm run typecheck` = 0 且 `npm run build` = 0
- 提交节奏待需求方确认(见交接);提交信息用中文 conventional commits

## Review Focus

1. **正常文件全程播放**:配额分支不得触达——零配额日志、零停泵、零读泵停车。干净样本断言零配额日志(Task 8)。
2. **暂停态配额停车**:timeupdate 停发,park 唤醒必须靠定时器兜底;挂死场景(播放头冻结)必须 5s 逃生出终态。损坏样本断言终态必为续播或干净报错(Task 4 实现,Task 8 断言)。
3. **重建窗口内换档/恢复**:`restartWith`、恢复点取到被 `load()` 重置的 currentTime=0。损坏样本 97% 尾部 seek 断言禁止 currentTime=0 落点(Task 2 实现,Task 8 断言)。
4. **waiting 跳段残留 pendingSeekStart**:logicalPosition 钉死旧值导致后续恢复点错位。isBufferedAt 分支消化(Task 3 实现,Task 8 歌词/进度跟随断言)。
5. **EOF 与 park 竞态**:ended 态下 remove/append 全非法。损坏样本尾部播放必须能走通(Task 5 实现,Task 8 断言)。

---

### Task 1: `resolveQuotaAction` 纯函数 + 单测

**Files:**
- Create: `src/client/quota.ts`
- Test: `test/quota.test.ts`

**Interfaces:**
- Consumes: 无(纯函数,无导入依赖)
- Produces: `resolveQuotaAction(ctx: { bufferedStart: number | null; removeEnd: number }): 'remove' | 'park' | 'recover'`;常量 `PARK_TICK_MS = 1000`、`PARK_STALL_MS = 5000`、`PENDING_HIGH = 128`、`PENDING_LOW = 64`(Task 4/5 接线用)

- [ ] **Step 1: 写失败测试 `test/quota.test.ts`**

```ts
// test/quota.test.ts — 配额超限处置决策(纯函数)
import { describe, test, expect } from 'vitest';
import { resolveQuotaAction } from '../src/client/quota';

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
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run test/quota.test.ts`
Expected: FAIL(模块不存在)

- [ ] **Step 3: 实现 `src/client/quota.ts`**

签名与常量按 Interfaces 块;函数体两行判断(null → recover;start < end → remove;否则 park)。文件头注释写清三态语义与「配额分支禁止丢分片」的背景(引 spec)。

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run test/quota.test.ts`
Expected: PASS(4 用例)

- [ ] **Step 5: 提交**

```bash
git add src/client/quota.ts test/quota.test.ts
git commit -m "feat: 配额处置纯函数 resolveQuotaAction(remove/park/recover 三态)"
```

---

### Task 2: 逻辑播放位 logicalPosition(②a 恢复点污染)

**Files:**
- Modify: `src/client/player-core.ts`(`restartWith` 约 L248、`handleStreamFailure` 约 L438、`dataFailResumeAt` 约 L657)

**Interfaces:**
- Consumes: 现有字段 `pendingSeekStart`
- Produces: `private logicalPosition(): number`(= `this.pendingSeekStart ?? this.video.currentTime`);Task 4 的 removeEnd 计算复用

- [ ] **Step 1: 实现 `logicalPosition()`**

放在 `dataFailResumeAt` 附近;方法注释说明「重建窗口内 load() 重置 currentTime,以待拨目标为准」。

- [ ] **Step 2: 替换三处污染点**

1. `handleStreamFailure`:`const resumeAt = resumeAtOverride ?? this.video.currentTime;` → `?? this.logicalPosition()`
2. `dataFailResumeAt`:`const candidate = this.video.currentTime;` → `this.logicalPosition()`(frontier 兜底分支里的 `candidate + 0.1` 随 candidate 自动修正)
3. `restartWith`:`const t = this.video.currentTime;` → `this.logicalPosition()`

其余取 currentTime 的点(进度条回调、waiting 跳段等)**不动**。

- [ ] **Step 3: 验证**

Run: `npm run typecheck && npm run build && npx vitest run`
Expected: 全绿(此任务无新增单测,行为证明在 Task 8;回归绿 = 未破坏现状)

- [ ] **Step 4: 提交**

```bash
git add src/client/player-core.ts
git commit -m "fix: 恢复点/换档位置改用逻辑播放位,重建窗口内不受 load() 重置污染"
```

---

### Task 3: 自拨头值匹配(②b 陈旧 seeking)

**Files:**
- Modify: `src/client/player-core.ts`(`onSeeking` 约 L631、`attachSourceBuffer` 拨头注释 约 L386、`loadedmetadata` 监听 约 L687、`teardownMediaSource` 约 L276)

**Interfaces:**
- Consumes: `pendingSeekStart`(Task 2 的 logicalPosition 语义依赖其清理时机,本任务定义清理点)
- Produces: `selfSeeking` 字段**移除**(全文三处引用一并删);pendingSeekStart 清理点 = onSeeking 值匹配分支 + isBufferedAt 分支

- [ ] **Step 1: 改 `onSeeking`**

顶部顺序:`rebuilding` 守卫(保留)→ 值匹配分支(`pendingSeekStart !== undefined && Math.abs(t - pendingSeekStart) < 0.25` → 消费置 undefined 并 return)→ `isBufferedAt(t)` 分支(**加一行** `this.pendingSeekStart = undefined;` 再 return——waiting 跳段触发的 buffered 内 seek 位置已就位,一并消化防 logicalPosition 钉死旧值)→ 其余用户 seek 重建路径不动。删除原 `selfSeeking` 消费分支。

- [ ] **Step 2: 改 `loadedmetadata` 监听**

保留 `rebuilding = false`;拨头逻辑保留但**不再读清 pendingSeekStart**(只读局部变量用于赋值);catch 分支不再复位任何标志(赋值失败时 pendingSeekStart 留存,logicalPosition 语义仍正确)。

- [ ] **Step 3: 移除 `selfSeeking`**

删字段声明、`teardownMediaSource` 的复位行、`attachSourceBuffer` 相关注释;attachSourceBuffer 的拨头段注释更新为「拨头在 loadedmetadata 执行,seeking 事件由 onSeeking 值匹配识别」。

- [ ] **Step 4: 验证**

Run: `npm run typecheck && npm run build && npx vitest run`
Expected: 全绿

- [ ] **Step 5: 提交**

```bash
git add src/client/player-core.ts
git commit -m "fix: 自拨头识别改值匹配,移除 selfSeeking 布尔标志,根治陈旧 seeking 竞态"
```

---

### Task 4: 配额分支重构 + park 状态机(含撞墙逃生)

**Files:**
- Modify: `src/client/player-core.ts`(`pumpBuffer` 约 L570、`teardownMediaSource`、类字段区)

**Interfaces:**
- Consumes: `resolveQuotaAction`/`PARK_TICK_MS`/`PARK_STALL_MS`(Task 1)、`logicalPosition()`(Task 2)
- Produces: 私有字段 `quotaParked`/`parkTimer`/`parkLastPosition`/`parkLastEvictions`/`parkLastProgressAt`;方法 `enterPark()`/`parkTick()`/`stopPark()`(Task 5/6 复用)

- [ ] **Step 1: pumpBuffer 顶部守卫加 park 短路**

`if (!sb || this.quotaParked) return;`(parked 时分片留队头;原 `sb.updating || 队列空` 守卫保留在其后)

- [ ] **Step 2: 重写 QuotaExceededError 分支**

顺序:分片无条件 `unshift` 回队头 → 记压力事件(Task 6 接口 `noteQuotaEvent(removeEnd)`,此处先直调日志占位)→ `resolveQuotaAction`:
- `'remove'`:`this.quotaEvictions++` 后发**一次** `sb.remove(bufferedStart, removeEnd)`,removeEnd 在判定前算好存局部变量;try/catch 包裹,catch 走 `enterPark()`;**解除 park 在发 remove 前**(`stopPark()`——remove 的 updateend 会触发 pumpBuffer 重试,park 短路必须已撤)
- `'park'`:`enterPark()`
- `'recover'`:`relieveQuotaPressure('恢复')`(Task 6 接口,先占位)→ `stopPark()` → `handleStreamFailure(this.gen, false, this.logicalPosition())`

else 分支(MS 未 open → 跳坏区恢复;其他错误 → warn + 丢当前分片续排)**保持原样**——非配额错误的丢弃语义不在本专项范围。

- [ ] **Step 3: 实现 park 状态机**

- `enterPark()`:已 parked 则 return;置位、`parkLastPosition = video.currentTime`、`parkLastEvictions = quotaEvictions`、`parkLastProgressAt = Date.now()`;`parkTimer = setInterval(() => this.parkTick(myGen), PARK_TICK_MS)`(myGen 取创建时的 `this.gen`)
- `parkTick(myGen)`:gen 失配 → `stopParkTimer()` 并 return;`moved = currentTime - parkLastPosition > 0.5`;`evicted = quotaEvictions !== parkLastEvictions`;有进展 → 刷新三个记忆值并 return;无进展且 `Date.now() - parkLastProgressAt > PARK_STALL_MS` → warn 日志 → `stopPark()` → `handleStreamFailure(myGen, false, this.logicalPosition())`;无进展未超时 → 检查可驱逐(`sb.buffered` 非空且 `start(0) < logicalPosition()-20` 且 `!sb.updating`)→ 可驱逐则 `stopPark()` + 发 `sb.remove`(驱逐成功由 updateend→pumpBuffer 自然续流)
- `stopParkTimer()`/`stopPark()`:清定时器置空;`stopPark()` 另清 `quotaParked`
- `teardownMediaSource`:清 `quotaParked`、`stopParkTimer()`(gen++ 已使回调失效,双保险)

- [ ] **Step 4: 验证**

Run: `npm run typecheck && npm run build && npx vitest run`
Expected: 全绿

- [ ] **Step 5: 提交**

```bash
git add src/client/player-core.ts
git commit -m "feat: 配额分支停泵化——驱逐单周期化 + park 撞墙 5s 逃生,杜绝丢分片"
```

---

### Task 5: EOF 延迟 + 读泵条数阈值

**Files:**
- Modify: `src/client/player-core.ts`(`pumpReader` 约 L504、`pumpBuffer` 顶部、`teardownMediaSource`)

**Interfaces:**
- Consumes: `PENDING_HIGH`/`PENDING_LOW`(Task 1)、Task 4 的 `quotaParked`
- Produces: 私有字段 `eofPending: boolean`、`pendingResumeTimer`(读泵恢复用)

- [ ] **Step 1: pumpReader done 分支改延迟 endOfStream**

`res.done` 时:MS open 且 SB 空闲且 `pendingBuffers.length === 0` 且 `!quotaParked` → 立即 `endOfStream`(正常文件路径,行为不变);否则置 `eofPending = true`。

- [ ] **Step 2: pumpBuffer 排空点补执行**

顶部守卫改为:`if (!sb || this.quotaParked) return; if (sb.updating || this.pendingBuffers.length === 0) { this.flushEofPending(); return; }`。`flushEofPending()`:`eofPending` 且队列空且 SB 空闲且 MS open → 清标志 + `endOfStream()`(try/catch 包裹)。append 成功后队列排空的场景由 updateend→pumpBuffer 自然走到该分支。

- [ ] **Step 3: 读泵条数阈值停车**

`pumpReader` 的 `step()` 顶部(gen 守卫后):`pendingBuffers.length > PENDING_HIGH` → 链式 `setTimeout` 200ms 轮询直至 `< PENDING_LOW` 再 `step()`(轮询回调带 myGen 守卫;为简不挂事件);正常文件 pending 常态 ~1 个分片,此分支零触达。`teardownMediaSource` 清 `eofPending` 与该轮询计时器。

- [ ] **Step 4: 验证**

Run: `npm run typecheck && npm run build && npx vitest run`
Expected: 全绿(视频 e2e 含自然播完用例,EOF 立即路径未被破坏即绿)

- [ ] **Step 5: 提交**

```bash
git add src/client/player-core.ts
git commit -m "feat: EOF 延迟到队列排空 + 读泵条数阈值停车,病态文件涓流恢复走通"
```

---

### Task 6: 配额日志降噪聚合

**Files:**
- Modify: `src/client/player-core.ts`(类字段区、Task 4/5 的占位点、`fail`、`destroy`)

**Interfaces:**
- Consumes: Task 4 的 `quotaEvictions`、`enterPark`
- Produces: 方法 `noteQuotaEvent(removeEnd: number)`(首条 warn 直出)、`relieveQuotaPressure(reason: string)`(汇总);字段 `inQuotaPressure`/`quotaEvents`/`quotaParks`

- [ ] **Step 1: 实现 `noteQuotaEvent`**

首次:置位、清零计数、`quotaParks = 0`,warn 直出(含 removeEnd,文案「MSE 配额压力开始,移除 Xs 前缓冲自救」);后续仅 `quotaEvents++`。`enterPark()` 内 `quotaParks++`(压力期外调用无副作用——非压力期本就不 park)。

- [ ] **Step 2: 实现 `relieveQuotaPressure` 并接线**

未处压力期则 return;否则打 info 汇总(「配额压力缓解/终止:事件 N 次,驱逐 M 次,停泵 K 次」)并复位。接线点:① `pumpBuffer` 成功 append 且队列排空时(Task 5 的 flush 分支前);② recover 分支(Task 4 占位);③ `fail()` 与 `teardownMediaSource`(理由「销毁」)。Task 4 的占位直调日志替换为 `noteQuotaEvent`。

- [ ] **Step 3: 验证**

Run: `npm run typecheck && npm run build && npx vitest run`
Expected: 全绿

- [ ] **Step 4: 提交**

```bash
git add src/client/player-core.ts
git commit -m "feat: 配额日志降噪——压力期首条直出 + 缓解/销毁时汇总"
```

---

### Task 7: AGENTS.md 踩坑记录同步

**Files:**
- Modify: `AGENTS.md`(踩坑记录节)

- [ ] **Step 1: 更新与新增条目**

更新「客户端 pumpReader 的水位线…静默丢 chunk」条目:配额自救现为「驱逐→停泵→逃生」,任何分支不丢分片。新增两条:「配额压力 = 停泵自愈(纯函数 resolveQuotaAction 三态;park 带定时器唤醒与 5s 无进展逃生)」「0s-seek 竞态 = 逻辑播放位 + 值匹配自拨(load() 重置 currentTime 的污染路径)」。文风对齐既有条目(机制 + 表现 + 结论)。

- [ ] **Step 2: 提交**

```bash
git add AGENTS.md
git commit -m "docs: AGENTS.md 同步配额停泵自愈与 0s 竞态根治的踩坑结论"
```

---

### Task 8: 全量回归 + 无头复现证据(终局验收)

**Files:**
- Modify(不入库): `%TEMP%/opencode/audio-repro.cjs`(扩展断言)
- Create(不入库): `%TEMP%/opencode/video-smoke.cjs`(视频页冒烟)

- [ ] **Step 1: 全量回归**

Run: `npm test && npm run typecheck && npm run build`
Expected: 210+ 全过、2 环境性跳过、typecheck/build = 0

- [ ] **Step 2: 扩展无头复现断言(临时脚本)**

audio-repro.cjs 增加:控制台日志捕获分类(配额 warn 条数、同 removeEnd 重复数、恢复触发次数);损坏样本(`C:\测试数据\音频\1398\江南_歌词.flac`)45s 与 97% 双点 seek 各 3 轮——断言:配额 warn ≤2 条、无同 removeEnd 连打、恢复 ≤3 次、终态 playing 或干净 errorText、**currentTime ≠ 0**、歌词 syncOk;干净样本(20s 生成曲)seek 断言零配额日志。

- [ ] **Step 3: 视频页冒烟(临时脚本)**

video-smoke.cjs:ffmpeg 生成 30s testsrc 样本 → 本地起服务 → `player.html` 起播、拖动 seek、换档(720p)各一次 → 断言 playing、落点准确、无错误终态。

- [ ] **Step 4: 汇总证据交需求方**

向用户出示:回归数字、双样本各轮 PHASE1/TAIL 状态行、日志分类统计、截图。损坏样本不入库(版权+体积)。

---

## Self-Review 记录

- **Spec 覆盖**:spec §1(配额重构)=Task 1/4/5/6;§2(逻辑播放位)=Task 2;§3(值匹配)=Task 3;§4(降噪)=Task 6;§5(文档)=Task 7;验证节=Task 8。评审定案 1-6 分别落 Task 4/5/4/1/2+3/6。无缺口。
- **类型一致性**:`resolveQuotaAction` 三态返回值、`PARK_TICK_MS` 等常量名、`logicalPosition()`、`noteQuotaEvent`/`relieveQuotaPressure` 在各任务 Interfaces 块中一致。
- **Review Focus**:五条输入类均有归属任务与断言(见头部)。
- **比例**:计划 ≈ spec 体量,无代码转写(仅纯函数测试与签名)。

# 播放核心稳定性专项设计(配额抖动 + 0s-seek 竞态)(2026-12-02)

## 意图与背景

音频播放功能验证中(损坏样本「江南.flac」+ 无头浏览器多轮复现)暴露两个**视频页与音频页共用**的 core 缺陷,机制均已实测钉死:

1. **配额抖动**:`pumpBuffer` 的 QuotaExceededError 处理链存在「remove 未生效即重复触发」——移除「播放头前 20s」旧缓冲只能腾出几 MB,而 pending 队列压着整个剩余文件,下一次 append 立刻再超限。实测同一 removeEnd 的 warn 连打 6 次;「无可移除范围」分支**静默丢分片**(丢分片 = buffered 空洞 = 后续卡死/SB error 的种子),最终演变成 SB error → 恢复链抖动。
2. **0s-seek 竞态**:恢复/重建窗口内 `video.load()` 把 currentTime 重置为 0。两条残留路径实测确认:
   - (a) **恢复点污染**:`handleStreamFailure` 默认 resumeAt 与 `dataFailResumeAt` 都取 `video.currentTime`——重建窗口内拿到被重置的 0,整个流从片头重建(实测尾部 seek 后流落在 0s);
   - (b) **陈旧 seeking 事件 vs loadedmetadata 时序**:自拨头在 loadedmetadata 里做,靠布尔标志 selfSeeking 让 onSeeking 跳过;标志若被窗口内其他 seeking 事件误消费,真实自拨事件被当作用户 seek → 误重建。且 loadedmetadata 处理器里 `pendingSeekStart` 先清空再拨头,值匹配无从谈起。

**优先级(需求方确认)**:正常文件绝不抖、零回归 > 损坏文件拖到任意位置可续播(允许跳过坏区几秒)。

## 目标

1. 配额路径**不再丢分片**:超限时「单次 remove 周期化 + 无可驱逐时停泵等播放推进」,任何分支不产生 buffered 空洞。
2. 0s 竞态根治:恢复点永不取到被 load() 污染的 currentTime;自拨头识别改为值匹配,陈旧 seeking 事件不再被当作用户 seek。
3. 配额日志降噪:压力期首条直出 + 缓解/销毁时汇总。
4. 损坏样本拖到任意位置可续播或有界干净终态(RECOVERY_LIMIT=3 不动)。
5. 正常文件行为零变化:配额分支正常文件不应触达;seek/恢复/水位线语义不变。

## 非目标

- pending 队列字节维上限(会改变所有文件的泵行为,与零回归优先冲突,明确否决)
- 服务端根治源文件时间戳损坏(-fflags +genpts 已实测无效,MSE 层无解;客户端有界处理)
- 恢复参数调整(RECOVERY_LIMIT=3、退避 1s/2s、重建阈值,均已定,不动)
- 恢复期 UI 文案(已定:无文案仅 loading,不动)
- Firefox/Safari 兼容承诺(以 Chrome MSE 为准)

## 反面目标(出现即失败)

- 正常文件出现任何新的停泵/驱逐行为(配额分支对正常文件是死代码路径)
- 丢分片逻辑以任何形式残留在配额分支
- 视频页 seek/恢复/换档回归
- 停泵后无法恢复(死锁:parked 且无唤醒源)

## 已决策(与需求方确认过)

| 决策点 | 结论 |
|---|---|
| 优先级 | 正常文件零回归 > 损坏文件可续播 |
| 配额修复方向 | 停泵代替丢分片;字节上限方案否决 |
| RECOVERY_LIMIT | 3,不动 |
| 驱逐边界 | 沿用「播放头前 20s」,不变 |
| 验收 | 损坏样本 45s/97% 双点 seek 多轮:续播或干净报错,无 0s 落点;干净样本全绿 |
| 无头验证形态 | 沿用现状(需求方确认):入库自动化 = 纯函数单测 + 全量 vitest;无头浏览器复现 = 临时脚本(不入库、不新增依赖),执行并出示截图/日志证据;损坏样本不入库(版权+体积) |

## 评审定案(2026-12-02 builder check)

评审代理以实现者视角审查后暴露 4 个设计缺口 + 2 个口径问题,处置如下([我] = 建设方按约束自行定案,[需求方] = 需求方拍板):

1. **park 撞墙逃生**[我]:park 的涓流论证依赖播放头推进,但病态文件播放头可能撞 buffered 末端冻结 → removeEnd 冻结 → 永无可驱逐 → 「既不续播也不报错」的静默挂死,违反反面目标。修复:park 状态维护「最近进展时刻」(成功驱逐或播放头推进 >0.5s 时刷新),**无进展超过 5s → 按数据层失败走 `handleStreamFailure`**(恢复点 = logicalPosition()),RECOVERY_LIMIT=3 保证有界,终态必为续播或干净报错。
2. **park 期间 EOF 交互**[我]:病态文件 bufferedAhead < 45s,水位线停不了读泵,pumpReader 会在 park 期间读到 EOF 并调 `ms.endOfStream()`——MS 进 ended 态后 `sb.remove`/`appendBuffer` 全部抛 InvalidStateError,涓流恢复必断。修复:pumpReader 的 done 分支改为**延迟 endOfStream**(置 eofPending),仅当队列排空且 SB 空闲时在 pumpBuffer 尾部执行;正常文件到达 EOF 时队列通常已排空,立即执行路径保留,行为零变化。
3. **pending 队列内存上界**[我]:否决字节上限维持不变(零回归),但 park 期间读泵会把剩余文件全部读进 JS 堆(视频源可达 GB 级)。修复:**读泵加条数阈值停车**(pendingBuffers > 128 暂停读取,回落 < 64 恢复)——纯暂停不丢数据,与水位线同性质;正常文件 pending 常态 ~1 个分片,零触达。
4. **空 buffered 的配额错误归属**[我]:现状落 else 分支丢分片递归,违反反面目标;映射成 park 会死等(remove 无范围永不翻转)。定案:`resolveQuotaAction` 入参 `bufferedStart: number | null`,null(空 buffered)→ 返回 **`'recover'`** → 走恢复链(有界,与数据层失败同语义)。
5. **`restartWith` 污染点**[我]:换档取 `video.currentTime` 与 ②a 同机制(重建窗口内被 load() 重置),纳入 logicalPosition 替换点。`waiting` 防御跳段维持原样(有 rebuilding 守卫,其跳转触发的 seeking 走 isBufferedAt 分支自然消化 pendingSeekStart,见 §3)。
6. **park/unpark 日志频率**[我]:涓流稳态下每秒一轮 park→remove→unpark,逐条记 info 即刷屏。定案:**不记逐秒循环日志**;压力期口径统一为「首条 warn(含 removeEnd)+ 缓解/销毁时汇总(含移除次数与停泵次数)」。

## 现状要点(实现者必读)

- 配额分支在 `src/client/pumpBuffer`(player-core.ts):QuotaExceededError → unshift 回队头 → `sb.remove(buffered.start(0), currentTime-20)`;remove 同步抛错或无可移除范围 → `pumpBuffer()` 递归 = **丢当前分片继续排空**。两处递归都必须消灭。
- `dataFailResumeAt()`/`handleStreamFailure()` 取 currentTime 的位置共三处(candidate、frontier 兜底、默认 resumeAt)。
- `pendingSeekStart` 生命周期:attachSourceBuffer 置位(仅 start>0)→ loadedmetadata 读出并清空后拨头。改造后**不在 loadedmetadata 清空**,由 onSeeking 值匹配消费。
- `selfSeeking` 布尔标志在 onSeeking/loadedmetadata/teardownMediaSource 三处出现,改造后整体移除。
- gen 令牌使在途异步失效(勿破坏);`teardownMediaSource` 是所有停泵状态/定时器的统一复位点。
- 水位线停泵先例:pumpReader 的 timeupdate 停靠模式。注意**暂停态没有 timeupdate**——停泵唤醒源必须用定时器,不能只靠 timeupdate。
- pumpBuffer 顶部守卫 `!sb || sb.updating || 队列空` 保留;新增 quotaParked 守卫。
- AGENTS.md 踩坑「无水位线撑爆配额 → 静默丢 chunk 卡死」仍有效,本专项不动水位线;完成后同步更新该条目表述。

## 设计

### 1. 配额路径重构(player-core.ts)

- 新增纯函数决策(沿 stream-strategy 惯例,便于单测):`resolveQuotaAction({ bufferedStart, removeEnd })` → `'remove' | 'park' | 'recover'`。配额分支不再有 drop 语义。
- QuotaExceededError 处理:
  1. 分片**无条件放回队头**;
  2. `resolveQuotaAction` 判定:
     - `'remove'`(`bufferedStart < removeEnd`,removeEnd = logicalPosition() - 20):发起**一次** `sb.remove(bufferedStart, removeEnd)`。单周期保证:sb.updating 守卫挡住在途 remove;updateend 后 pumpBuffer 自动重试 append;若再超限且已无可驱逐 → park,不会形成 remove 连环。
     - `'park'`(无可驱逐范围):置 `quotaParked` + 启动 1s 定时器。定时器每次重算 removeEnd(随播放头推进扩大)→ 变得可驱逐时发起 remove → updateend → 解除 park → pumpBuffer。停泵期间 pumpBuffer 顶部守卫直接 return(分片留队头)。
     - `'recover'`(`bufferedStart === null`,即空 buffered,评审定案 4):走 `handleStreamFailure`(恢复点 = logicalPosition()),有界,不丢分片不死等。
  3. remove 同步抛错(updating 竞态等)→ 同样走 park,**不递归丢分片**。
- **park 撞墙逃生**(评审定案 1):park 状态维护「最近进展时刻」(成功驱逐或播放头推进 >0.5s 刷新);park 定时器检查无进展 >5s → 按 `handleStreamFailure` 走恢复链。杜绝「播放头冻结 + 永无可驱逐」的静默挂死。
- **读泵条数阈值**(评审定案 3):pumpReader 在 `pendingBuffers.length > 128` 时暂停读取、回落 < 64 恢复——纯暂停不丢数据,与秒级水位线同性质;防止 park 期间整个剩余文件堆进 JS 堆。正常文件 pending 常态 ~1 个分片,零触达。
- **EOF 延迟**(评审定案 2):pumpReader 的 done 分支不再直接 `endOfStream`,置 `eofPending`;pumpBuffer 在「队列排空 + SB 空闲」时检查并执行。否则病态文件 park 期间读到 EOF → MS 进 ended → 后续 remove/append 全部 InvalidStateError,涓流恢复必断。正常文件到达 EOF 时队列通常已排空 → 立即执行路径保留,行为零变化。
- 停泵的上游效应:pumpReader 因 bufferedAhead 高水位早已停靠,TCP 背压沿浏览器→Node→ffmpeg 传导,全链路无堆积。播放消耗 1s/s,驱逐窗口扩大 1s/s,队列以涓流速度排空或有界恢复——系统自平衡。
- 复位点:`teardownMediaSource` 清 quotaParked/eofPending/压力计数 + 定时器(gen 已 ++,定时器回调带 gen 守卫);destroy 同。
- 正常文件零触达论证:水位线保证缓冲领先 ≤45s;Chrome 配额 ~150MB,45s 常规内容(约 57MB 4K 上限)远小于配额 → 分支只在病态数据(时间戳损坏致 MSE 内部核算异常膨胀,实测 31MB 即超限)或超长时间播放积累下触达。

### 2. 逻辑播放位(0s 竞态 ②a)

- `logicalPosition(): number` = `pendingSeekStart ?? video.currentTime`(重建窗口内 currentTime 被 load() 污染,以待拨目标为准)。
- 替换点:`handleStreamFailure` 默认 resumeAt、`dataFailResumeAt` 的 candidate 与 frontier 兜底、配额 removeEnd、**`restartWith` 的换档位置**(评审定案 5,同机制补全)。

### 3. 自拨头值匹配(0s 竞态 ②b)

- onSeeking 顶部顺序:`rebuilding` 守卫(保留)→ **值匹配自拨识别**:`pendingSeekStart !== undefined && |t - pendingSeekStart| < 0.25` → 跳过重建处理并 return。**不在此消费 pendingSeekStart**——消费点在 seeked(见下),避免重建窗口内杂散事件提前消费。
- **seeked 处理器(实现期定案)**:值匹配(|t - pendingSeekStart| < 0.25)→ 消费 pendingSeekStart + 补播(autoPlay 未被 canplay 消费时在此 play)。依据:实测尾部 seek 冻结在落点——canplay 在拨头落地前(位置 0 的就绪态)触发,而 teardown→sourceopen 窗口内 pendingSeekStart 短暂为 undefined,旧媒体翻腾出的 canplay 消费了 autoPlay 并在 0 处 play();随后拨头重置元素,无人补播。canplay 守卫须同时含 `rebuilding || pendingSeekStart !== undefined`;seeked 后 readyState 已是 4,canplay 不再触发,补播只能挂 seeked。两处消费经 autoPlay 标志互斥幂等。
- loadedmetadata 处理器:`rebuilding = false` + 执行拨头赋值,**不读清 pendingSeekStart**。
- `selfSeeking` 布尔标志及其三处引用整体移除;teardown 清 pendingSeekStart(新流 start=0 时 attachSourceBuffer 不重新置位,残留旧值会误吞用户 seek)。
- start=0 的初始加载不置 pendingSeekStart(现状),窗口内 seeking≈0 由 rebuilding 守卫覆盖。

### 4. 日志降噪

- pumpBuffer 维护压力期计数:首条配额 warn 直出(保留 removeEnd 诊断信息),后续静默计数;append 成功(压力缓解)或 teardown/destroy 时打汇总(含移除次数与停泵次数)。
- **不记逐秒 park/unpark 循环日志**(评审定案 6:涓流稳态每秒一轮,逐条必刷屏)。

### 5. 文档同步

- AGENTS.md:踩坑记录补「配额自救 = 停泵不丢分片」与「0s 竞态 = 逻辑播放位 + 值匹配自拨」两条;更新既有「静默丢 chunk」条目表述指向新语义。

## 验证

- **单测**(vitest,纯函数):
  - `resolveQuotaAction`:remove/park/recover 三分支边界、removeEnd 随播放头推进的翻转、空 buffered 归属;
  - 读泵条数阈值与 park 逃生的判定逻辑(可提取的纯判定部分)。
- **全量回归**:`npm test` 全绿(视频路径 e2e 全绿为硬性门槛)+ `npm run typecheck`。
- **无头浏览器复现**(形态已定:临时脚本不入库、不新增依赖,执行并出示证据),audio-repro.cjs 扩展断言,损坏样本与干净样本各多轮:
  - 干净样本(20s 生成曲):seek 任意位置 100% 续播、歌词同步、**零配额日志**;
  - 损坏样本(江南_歌词.flac,不入库):45s 与 97% 尾部 seek——配额 warn 聚合后 ≤2 条、无同一 removeEnd 连打,恢复链触发有界(≤3),终态为续播或干净报错,**禁止 currentTime=0 落点**;
  - 视频页手动 smoke:起播/拖动 seek/换档各一次。
